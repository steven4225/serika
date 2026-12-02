import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { ConfigUpgradeRequiredError, defaultContextBudget } from "@serika/assistant";
import { updateDesktopConfig } from "./module-settings.js";

/** Desktop defaults sit above the 30s Shell / 120s Run floors so a >30s task can finish. */
export const DESKTOP_DEFAULT_TOTAL_TIMEOUT_MS = 600_000;
export const DESKTOP_DEFAULT_SHELL_TIMEOUT_MS = 300_000;

export function isDesktopTestMock(env: NodeJS.ProcessEnv): boolean {
  return env.RUNLOOM_MODEL === "mock" || (env.RUNLOOM_DESKTOP_TEST === "1" && !env.RUNLOOM_MODEL);
}

export interface DesktopConfigResolution {
  configPath: string;
  generated: boolean;
  patched: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Fill missing timeout fields on a generated desktop config. Explicit values
 * already present are left alone. Does not enable Shell without a workspace.
 */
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
  const previousShell = isRecord(modules.shell) ? modules.shell : {};
  const enabled = typeof previousShell.enabled === "boolean" ? previousShell.enabled : workspace !== undefined;
  const timeoutMs = typeof previousShell.timeoutMs === "number" ? previousShell.timeoutMs : DESKTOP_DEFAULT_SHELL_TIMEOUT_MS;
  if (typeof previousShell.timeoutMs !== "number" || typeof previousShell.enabled !== "boolean") patched = true;
  modules.shell = { ...previousShell, enabled, timeoutMs };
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
  const modules: Record<string, unknown> = {
    pomodoro: { enabled: true },
    memory: { enabled: true, autoConsolidate: true },
    task: { enabled: true },
    shell: {
      enabled: workspace !== undefined,
      timeoutMs: DESKTOP_DEFAULT_SHELL_TIMEOUT_MS,
    },
  };
  if (workspace !== undefined) {
    modules["read-file"] = { enabled: true };
    modules.checkpoint = { enabled: true };
  }
  return {
    version: 2,
    projectDirectory: workspace ?? null,
    ...(workspace === undefined ? {} : { authorizedDirectories: [{ path: workspace, access: "readwrite" }] }),
    modules,
    run: { totalTimeoutMs: DESKTOP_DEFAULT_TOTAL_TIMEOUT_MS },
    contextCompaction: defaultContextBudget(),
  };
}

/**
 * Resolve the TUI config the desktop process passes to `createRuntimeApp`.
 *
 * `RUNLOOM_CONFIG` wins and is not rewritten. Otherwise a file in Electron
 * applicationHome (outside any workspace) is created or patched so both timeout
 * budgets are present.
 */
export async function resolveDesktopConfig(options: {
  env: NodeJS.ProcessEnv;
  applicationHome: string;
  cwd?: string;
}): Promise<DesktopConfigResolution> {
  const explicit = options.env.RUNLOOM_CONFIG?.trim();
  if (explicit) {
    return { configPath: explicit, generated: false, patched: false };
  }

  const configPath = join(options.applicationHome, "config.json");
  const workspace = options.env.RUNLOOM_WORKSPACE?.trim() || undefined;
  await mkdir(options.applicationHome, { recursive: true });
  let generated = false, patched = false;
  try {
    await updateDesktopConfig(configPath, options.cwd ?? process.cwd(), async raw => {
      if (raw === undefined) {
        generated = true;
        return `${JSON.stringify(defaultDesktopConfig(workspace), null, 2)}\n`;
      }
      const parsed: unknown = JSON.parse(raw);
      if (!isRecord(parsed)) throw new Error("Desktop config must be an object");
      const next = withDesktopTimeouts(parsed, workspace, configPath);
      patched = next.patched;
      return patched ? `${JSON.stringify(next.config, null, 2)}\n` : undefined;
    }, { allowCreate: true, dataDirectory: join(options.applicationHome, "data") });
  } catch (error) {
    if (error instanceof ConfigUpgradeRequiredError) throw error;
    throw new Error(`Cannot read or update desktop config ${configPath}; refusing to replace it`, { cause: error });
  }
  return { configPath, generated, patched };
}

/** Explicit setup enables source-checked automatic consolidation. */
export async function enableDesktopMemory(configPath: string, cwd = process.cwd(), dataDirectory?: string): Promise<() => Promise<void>> {
  const result = await updateDesktopConfig(configPath, cwd, async before => {
    const config = JSON.parse(before!);
    if (!isRecord(config) || config.modules !== undefined && !isRecord(config.modules)) throw new Error("无法读取模块配置");
    const modules = isRecord(config.modules) ? config.modules : {};
    const memory = isRecord(modules.memory) ? modules.memory : {};
    const next = { ...config, modules: { ...modules, memory: { ...memory, enabled: true, autoConsolidate: true } } };
    return `${JSON.stringify(next, null, 2)}\n`;
  }, dataDirectory ? { dataDirectory } : {});
  return result.rollback ?? (async () => {});
}
