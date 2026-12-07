import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import type { AssistantAssembly } from "./assembly.js";
import type { ResolvedTuiModuleConfig } from "./tui-module-config.js";
import { dirname, join, resolve, sep } from "node:path";

export const serikaCodeRoot = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url))))) + sep;

export interface ProtectedPaths {
  controlPaths: readonly string[];
  credentialPaths: readonly string[];
}

const isCaseInsensitivePlatform = (platform: NodeJS.Platform = process.platform): boolean =>
  platform === "darwin" || platform === "win32";

export function normalizePathForCompare(path: string, platform: NodeJS.Platform = process.platform): string {
  const resolved = resolve(path);
  return isCaseInsensitivePlatform(platform) ? resolved.toLowerCase() : resolved;
}

export function isPathWithin(root: string, target: string, platform: NodeJS.Platform = process.platform): boolean {
  const normalizedRoot = normalizePathForCompare(root, platform);
  const normalizedTarget = normalizePathForCompare(target, platform);
  return normalizedTarget === normalizedRoot || normalizedTarget.startsWith(normalizedRoot.endsWith(sep) ? normalizedRoot : normalizedRoot + sep);
}

/** SBPL regexes ignore inline `(?i)`; expand ASCII letters to `[xX]` classes for case-insensitive matching. */
export function caseInsensitiveSbplRegex(pattern: string): string {
  let out = "";
  let inClass = false;
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]!;
    if (ch === "\\" && i + 1 < pattern.length) {
      out += ch + pattern[++i]!;
      continue;
    }
    if (ch === "[" && !inClass) { inClass = true; out += ch; continue; }
    if (ch === "]" && inClass) { inClass = false; out += ch; continue; }
    if (!inClass && /[a-zA-Z]/.test(ch)) out += `[${ch.toLowerCase()}${ch.toUpperCase()}]`;
    else out += ch;
  }
  return out;
}

const gitControlEntry = "(config($|[.]lock$|[.]worktree($|[.]lock$)|/)|commondir($|[.]lock$|/)|hooks($|/))";

// The same expressions are consumed by JavaScript and the Seatbelt compiler.
export const protectedNames = {
  control: `(^|/)[.]git($|/(${gitControlEntry}|worktrees/[^/]+/${gitControlEntry}))|(^|/)Serika[.]command$`,
  modulesControl: `(^|/)[.]git/modules/(.*/)?${gitControlEntry}`,
  gitMetadataDirectories: "(^|/)[.]git/(modules|worktrees)($|/)",
  credential: "(^|/)([.]env($|[.])|[.](ssh|aws|gnupg)(/|$)|[.](netrc|npmrc|pypirc|git-credentials)($|/)|[.]docker/config[.]json($|/))",
};

export function isProtectedPath(options: ProtectedPaths & { path: string; write: boolean }): boolean {
  const path = resolve(options.path);
  if (new RegExp(protectedNames.credential, "i").test(path) || options.credentialPaths.some(root => isPathWithin(root, path))) return true;
  return options.write && (new RegExp(protectedNames.control, "i").test(path) ||
    new RegExp(protectedNames.modulesControl, "i").test(path) ||
    [...options.controlPaths, ...options.credentialPaths].some(root => isPathWithin(root, path) || isPathWithin(path, root)));
}

export function protectedPathFilter(options: ProtectedPaths & { write: boolean }): string {
  const paths = options.write ? [...options.controlPaths, ...options.credentialPaths] : options.credentialPaths;
  const regex = (pattern: string) => `(regex #${JSON.stringify(caseInsensitiveSbplRegex(pattern))})`;
  const controls = options.write ? `${regex(protectedNames.control)} ${regex(protectedNames.modulesControl)}` : "";
  return `(require-any ${paths.map(path => `(subpath ${JSON.stringify(path)})`).join(" ")} ${regex(protectedNames.credential)} ${controls})`;
}

export function configuredProtectedPaths(options: {
  assembly: AssistantAssembly | undefined; config: ResolvedTuiModuleConfig | undefined; cwd: string;
  home?: string | undefined; env?: NodeJS.ProcessEnv;
}): { protectedPaths: string[]; credentialPaths: string[] } {
  const { assembly, config, cwd } = options;
  return {
    credentialPaths: [
      ...(options.home ? [resolve(cwd, options.home, "env")] : []),
      ...(assembly?.dataDirectory ? [resolve(cwd, assembly.dataDirectory, "../env")] : []),
      ...["RUNLOOM_ENV_FILE", "RUNLOOM_HOST_ENV_FILE", "RUNLOOM_WORKER_ENV_FILE"].flatMap(key => options.env?.[key] ? [resolve(cwd, options.env[key]!)] : []),
    ],
    protectedPaths: [
      ...(config?.configPath ? [config.configPath, `${config.configPath}.lock`] : []),
      ...(options.home ? ["config.json", "config.json.lock"].map(path => resolve(cwd, options.home!, path)) : []),
      ...(options.env?.RUNLOOM_NOTIFICATION_HELPER ? [resolve(cwd, options.env.RUNLOOM_NOTIFICATION_HELPER)] : []),
      ...(assembly?.dataDirectory ? [resolve(cwd, assembly.dataDirectory)] : []),
      resolve(homedir(), ".config/serika"), resolve(homedir(), "Applications/Serika-releases"), resolve(homedir(), "Applications/Serika.command"),
      serikaCodeRoot,
      ...(config?.computer?.executable ? [config.computer.executable] : []),
      ...(config?.mcpServers?.flatMap(server => server.command.startsWith("/") ? [server.command] : []) ?? []),
      ...(config?.automation?.skills?.map(skill => resolve(cwd, skill.directory)) ?? []),
    ],
  };
}

const gitControlPaths = (gitDirectory: string): string[] => ["config", "config.lock", "config.worktree", "config.worktree.lock", "commondir", "commondir.lock", "hooks"].map(name => join(gitDirectory, name));

/** Inspect only the target's ancestors and the Git controls they name. */
export async function gitControlsForTarget(target: string): Promise<string[]> {
  const { lstat, readFile, realpath } = await import("node:fs/promises");
  const missing = (error: unknown) => error instanceof Error && "code" in error && ["ENOENT", "ENOTDIR"].includes(String(error.code));
  const canonical = async (path: string) => { try { return await realpath(path); } catch (error) { if (missing(error)) return path; throw error; } };
  for (let directory = resolve(target);; directory = dirname(directory)) {
    const markerPath = join(directory, ".git");
    let stats: Awaited<ReturnType<typeof lstat>> | undefined;
    try { stats = await lstat(markerPath); } catch (error) { if (!missing(error)) throw error; }
    let gitDirectory: string | undefined;
    let common: string | undefined;
    if (stats) {
      gitDirectory = markerPath;
      if (stats.isFile()) {
        const marker = /^gitdir: (.+)\r?\n?$/.exec(await readFile(markerPath, "utf8"));
        if (!marker?.[1]) return [markerPath];
        gitDirectory = resolve(directory, marker[1]);
      }
    } else {
      try {
        common = (await readFile(join(directory, "commondir"), "utf8")).trim();
        gitDirectory = directory;
      } catch (error) { if (!missing(error)) throw error; }
      if (!gitDirectory) {
        try {
          if ((await lstat(join(directory, "HEAD"))).isFile() && (await lstat(join(directory, "objects"))).isDirectory()) gitDirectory = directory;
        } catch (error) { if (!missing(error)) throw error; }
      }
    }
    if (gitDirectory) {
      const paths = gitControlPaths(gitDirectory);
      if (common === undefined) {
        try { common = (await readFile(join(gitDirectory, "commondir"), "utf8")).trim(); }
        catch (error) { if (!missing(error)) throw error; }
      }
      if (common !== undefined) paths.push(...gitControlPaths(resolve(gitDirectory, common)));
      return Promise.all(paths.map(canonical));
    }
    if (dirname(directory) === directory) return [];
  }
}
