import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { AUTONOMOUS_TOTAL_TIMEOUT_MS } from "./foreground-autonomy.js";
import type { HerdrTarget } from "./herdr.js";
import { expandHomePrefix } from "./workspace-path.js";

export { userWaitLabel } from "./user-wait-label.js";
export const TASK_TRUST_IDLE_MS = AUTONOMOUS_TOTAL_TIMEOUT_MS;
export const taskTrustKey = (input: { threadId: string; workTaskId?: string | undefined }): string =>
  input.workTaskId ? `task:${input.workTaskId}` : `thread:${input.threadId}`;

export type TaskTrustKind = "files" | "host-shell" | "pi-target" | "pi-control" | "computer";

export interface TaskTrustGrant { id: string; scopeKey: string; kind: TaskTrustKind; label: string }
interface Grant extends TaskTrustGrant { path?: string; tool?: string; fingerprint?: string; bundleId?: string; target?: HerdrTarget }
interface Scope { key: string; threadId: string; workTaskId?: string; activityAt: number; runs: number; grants: Grant[] }

function within(root: string, path: string): boolean {
  const rel = relative(resolve(root), resolve(path));
  return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
}

export function fileAllowlistRoot(roots: readonly string[], input: unknown, workspace: string | undefined, scope: { kind: string; argument: string } | undefined): string | undefined {
  if (scope?.kind !== "directoryPath" || typeof input !== "object" || input === null) return undefined;
  const rec = input as Record<string, unknown>;
  const raw = typeof rec[scope.argument] === "string" && (rec[scope.argument] as string).length > 0 ? rec[scope.argument] as string : undefined;
  if (!raw) return undefined;
  const base = typeof rec.directory === "string" && isAbsolute(rec.directory) ? rec.directory : workspace;
  const path = isAbsolute(raw) ? resolve(raw) : base ? resolve(base, raw) : undefined;
  if (!path) return undefined;
  return roots.map(r => resolve(r)).filter(r => within(r, path)).sort((a, b) => b.length - a.length)[0];
}

export function hostShellCwd(input: unknown, workspace: string | undefined, home = homedir()): string | undefined {
  if (typeof input !== "object" || input === null) return undefined;
  const rec = input as Record<string, unknown>;
  const cwd = typeof rec.cwd === "string" && rec.cwd.length > 0 ? expandHomePrefix(rec.cwd, home) : undefined;
  const dir = typeof rec.directory === "string" && rec.directory.length > 0 ? expandHomePrefix(rec.directory, home) : undefined;
  if (cwd !== undefined && isAbsolute(cwd)) return resolve(cwd);
  const base = dir !== undefined && isAbsolute(dir) ? dir : workspace;
  return base === undefined ? undefined : resolve(base, cwd ?? ".");
}

export interface TaskTrust {
  key(input: { threadId: string; workTaskId?: string | undefined }): string;
  noteRunStart(input: { threadId: string; workTaskId?: string | undefined }): string;
  noteRunEnd(key: string | undefined): void;
  end(key: string): void;
  scopeKey(): string | undefined;
  allowsFile(key: string, root: string): boolean;
  grantFile(key: string, root: string): void;
  allowsHostShell(key: string, tool: string, cwd: string): boolean;
  grantHostShell(key: string, tool: string, cwd: string): void;
  pinnedTarget(key: string): HerdrTarget | undefined;
  pinTarget(key: string, target: HerdrTarget): void;
  clearPi(key: string): void;
  allowsPiControl(key: string, fingerprint: string): boolean;
  grantPiControl(key: string, fingerprint: string): void;
  allowsComputer(key: string, bundleId: string): boolean;
  grantComputer(key: string, bundleId: string): void;
  list(threadId: string): TaskTrustGrant[];
  forget(id: string): boolean;
}

export function createTaskTrust(now: () => number = Date.now): TaskTrust {
  const scopes = new Map<string, Scope>();
  let nextId = 1, activeKey: string | undefined;

  const live = (key: string): Scope | undefined => {
    const scope = scopes.get(key);
    if (!scope) return undefined;
    if (scope.runs === 0 && now() - scope.activityAt > TASK_TRUST_IDLE_MS) { scopes.delete(key); return undefined; }
    return scope;
  };

  const add = (key: string, grant: Omit<Grant, "id" | "scopeKey">): void => {
    const scope = live(key);
    if (!scope || scope.runs === 0) return;
    if (scope.grants.some(i => i.kind === grant.kind && i.path === grant.path && i.tool === grant.tool && i.fingerprint === grant.fingerprint && i.bundleId === grant.bundleId)) return;
    scope.activityAt = now();
    scope.grants.push({ id: `t${nextId++}`, scopeKey: key, ...grant, ...(grant.target ? { target: structuredClone(grant.target) } : {}) });
  };

  return {
    key: taskTrustKey,
    noteRunStart(input) {
      const key = taskTrustKey(input), existing = live(key);
      const scope = existing ?? { key, threadId: input.threadId, ...(input.workTaskId ? { workTaskId: input.workTaskId } : {}), activityAt: now(), runs: 0, grants: [] };
      if (!existing) scopes.set(key, scope);
      scope.runs += 1; scope.activityAt = now(); activeKey = key;
      return key;
    },
    noteRunEnd(key) {
      if (!key) return;
      const scope = scopes.get(key);
      if (scope) { scope.runs = Math.max(0, scope.runs - 1); scope.activityAt = now(); }
      if (activeKey === key) activeKey = undefined;
    },
    end(key) { scopes.delete(key); if (activeKey === key) activeKey = undefined; },
    scopeKey: () => activeKey,
    allowsFile: (key, root) => !!live(key)?.grants.some(g => g.kind === "files" && g.path !== undefined && within(g.path, root)),
    grantFile: (key, root) => { const p = resolve(root); add(key, { kind: "files", path: p, label: `本任务内，授权目录 ${p} 下的文件不再逐次确认` }); },
    allowsHostShell: (key, tool, cwd) => !!live(key)?.grants.some(g => g.kind === "host-shell" && g.tool === tool && g.path !== undefined && within(g.path, cwd)),
    grantHostShell: (key, tool, cwd) => { const p = resolve(cwd); add(key, { kind: "host-shell", tool, path: p, label: `本任务内，${tool} 在 ${p} 及其子目录不再逐次确认` }); },
    pinnedTarget: key => { const t = live(key)?.grants.find(g => g.kind === "pi-target")?.target; return t ? structuredClone(t) : undefined; },
    pinTarget(key, target) {
      const scope = live(key);
      if (!scope || scope.runs === 0) return;
      scope.grants = scope.grants.filter(g => g.kind !== "pi-target");
      scope.activityAt = now();
      scope.grants.push({ id: `t${nextId++}`, scopeKey: key, kind: "pi-target", target: structuredClone(target), label: `本任务内沿用 Pi ${target.session}（${target.paneId} / ${target.terminalId}），直到身份变化` });
    },
    clearPi(key) { const s = scopes.get(key); if (s) s.grants = s.grants.filter(g => g.kind !== "pi-target" && g.kind !== "pi-control"); },
    allowsPiControl: (key, fp) => !!live(key)?.grants.some(g => g.kind === "pi-control" && g.fingerprint === fp),
    grantPiControl: (key, fp) => add(key, { kind: "pi-control", fingerprint: fp, label: "本任务内，同一 Pi 目标的 prompt/input/stop 不再逐次确认" }),
    allowsComputer: (key, bundleId) => !!live(key)?.grants.some(g => g.kind === "computer" && g.bundleId === bundleId),
    grantComputer: (key, bundleId) => add(key, { kind: "computer", bundleId, label: `本任务内，操作 ${bundleId} 不再逐次确认` }),
    list: threadId => [...scopes.values()].filter(s => s.threadId === threadId && live(s.key)).flatMap(s => s.grants.map(({ id, scopeKey, kind, label }) => ({ id, scopeKey, kind, label }))),
    forget(id) {
      for (const scope of scopes.values()) {
        const idx = scope.grants.findIndex(g => g.id === id);
        if (idx < 0) continue;
        if (scope.grants[idx]!.kind === "pi-target") scope.grants = scope.grants.filter(g => g.kind !== "pi-target" && g.kind !== "pi-control");
        else scope.grants.splice(idx, 1);
        return true;
      }
      return false;
    },
  };
}
