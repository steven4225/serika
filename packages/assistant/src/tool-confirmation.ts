import { randomUUID } from "node:crypto";
import type { Writable } from "node:stream";
import type { BeforeToolExecute, BeforeToolExecuteInput, ToolExecutionDecision } from "@serika/core";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ToolConfirmationCard, ToolPermissionFacts } from "./module-host.js";
import type { ReminderConfirmationFields } from "./reminder-speech.js";
import { fileAllowlistRoot, hostShellCwd, type TaskTrust } from "./task-trust.js";
import { validateWorkspacePath } from "./workspace-path.js";
import type { HerdrControl, HerdrTarget } from "./herdr.js";

export interface ToolConfirmation {
  beforeToolExecute: BeforeToolExecute;
  handleLine(line: string): boolean;
  getPending(): PendingToolApproval | undefined;
  resolveApproval(input: { approvalId: string; decision: "allow" | "deny"; remember?: boolean }): boolean;
  subscribePending(listener: (pending: PendingToolApproval | undefined) => void): () => void;
  setPendingAuthorization(rule: RunAuthorizationInput): void;
  setPendingShellAuthorization(): void;
  setPendingWebAuthorization(origins: readonly string[]): void;
  beginRun(autonomous?: boolean, source?: "telegram"): void;
  endRun(): void;
  listRemembered(): RememberedGrant[];
  snapshot(): {
    autonomousFiles: boolean;
    fileAuthorizations: readonly RunAuthorization[];
    shell: boolean;
    web: WebAuthorization | null;
    blocked: string[];
    remembered: RememberedGrant[];
  };
  forgetRemembered(id: string): boolean;
}

export interface RememberedGrant {
  id: string;
  agentId: string;
  toolName: string;
  kind: "tool" | "directory" | "origin";
  scope: string;
  label: string;
}

export type ToolRiskLookup = (toolName: string) => string | undefined;

export interface PendingToolApproval {
  approvalId: string;
  toolCallId: string;
  toolName: string;
  input: unknown;
  preview: string;
  remember?: { label: string };
  reminder?: ReminderConfirmationFields;
  herdr?: { target: HerdrTarget; action: HerdrControl; selectionVersion: number };
}

export interface RunAuthorization {
  directory: string;
  allowedPaths: readonly string[];
  tools: readonly string[];
  lifetime: "run";
}

export type RunAuthorizationInput = Omit<RunAuthorization, "directory"> & { directory?: string };

export interface WebAuthorization {
  allowedOrigins: readonly string[];
  lifetime: "run";
}

export type ToolConfirmationPrompt = (input: BeforeToolExecuteInput) => string | Promise<string | undefined> | undefined;

const MAX_REMEMBERED_GRANTS = 64;
type GrantCandidate = Omit<RememberedGrant, "id">;

const abortReason = (signal: AbortSignal): unknown => signal.reason ?? new DOMException("Agent operation aborted", "AbortError");

function stringArgument(input: unknown, argument: string): string | undefined {
  if (typeof input !== "object" || input === null || !(argument in input)) return undefined;
  const value = (input as Record<string, unknown>)[argument];
  return typeof value === "string" ? value : undefined;
}

function scopedPath(facts: ToolPermissionFacts | undefined, input: unknown): string {
  const path = facts?.scope?.kind === "directoryPath" ? stringArgument(input, facts.scope.argument) : undefined;
  return path ? path : ".";
}

function normalizeAuthorization(
  rule: RunAuthorizationInput,
  defaultDirectory: string | undefined,
  facts: (toolName: string) => ToolPermissionFacts | undefined,
): RunAuthorization {
  if (rule.lifetime !== "run") throw new Error('Only lifetime "run" is supported');
  const directoryValue = rule.directory ?? defaultDirectory;
  if (directoryValue === undefined) throw new Error("A workspace root is required for run authorization");
  const directory = resolve(directoryValue);
  const tools = [...new Set(rule.tools)];
  if (tools.length === 0) throw new Error("At least one file tool is required");
  for (const toolName of tools) {
    const toolFacts = facts(toolName);
    if (toolFacts?.defaults?.runAuthorization !== "scope" || toolFacts.scope?.kind !== "directoryPath") {
      throw new Error(`Tool is not eligible for run authorization: ${toolName}`);
    }
  }
  const allowedPaths = rule.allowedPaths.map(path => {
    const validated = validateWorkspacePath(directory, path);
    if (!validated.ok) throw new Error(`Invalid authorization path ${JSON.stringify(path)}: ${validated.message}`);
    return validated.relativePath;
  });
  if (allowedPaths.length === 0) throw new Error("At least one workspace path is required");
  return { directory, allowedPaths: [...new Set(allowedPaths)], tools, lifetime: "run" };
}

function authorizationAllows(authorization: RunAuthorization | undefined, input: BeforeToolExecuteInput, facts: ToolPermissionFacts | undefined): boolean {
  if (!authorization || !(authorization.tools as readonly string[]).includes(input.toolName)) return false;
  const requested = validateWorkspacePath(
    authorization.directory,
    relative(authorization.directory, resolve(stringArgument(input.input, "directory") ?? authorization.directory, scopedPath(facts, input.input))),
  );
  return requested.ok && authorization.allowedPaths.some(allowed =>
    requested.relativePath === allowed || allowed === "" || requested.relativePath.startsWith(`${allowed}${sep}`));
}

function normalizeWebOrigin(origin: string): string {
  let parsed: URL;
  try { parsed = new URL(origin); } catch { throw new Error(`Invalid web origin ${JSON.stringify(origin)}`); }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Web origin must use http or https: ${JSON.stringify(origin)}`);
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") {
    throw new Error(`Web authorization requires an exact origin without credentials or path: ${JSON.stringify(origin)}`);
  }
  return parsed.origin;
}

function scopedOrigin(facts: ToolPermissionFacts | undefined, input: unknown): string | undefined {
  if (facts?.scope?.kind !== "origin") return undefined;
  const value = stringArgument(input, facts.scope.argument);
  if (value === undefined) return undefined;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : undefined;
  } catch { return undefined; }
}

function webAuthorizationAllows(authorization: WebAuthorization | undefined, input: BeforeToolExecuteInput, facts: ToolPermissionFacts | undefined): boolean {
  if (!authorization || facts?.defaults?.runAuthorization !== "scope") return false;
  const origin = scopedOrigin(facts, input.input);
  return origin !== undefined && authorization.allowedOrigins.includes(origin);
}

const confirmationPrompt = (toolName: string, input: unknown) => `\nTool: ${toolName}\nInput: ${JSON.stringify(input)}\nAllow this call? [y/n] `;

function grantCandidate(
  input: BeforeToolExecuteInput,
  directory: string | undefined,
  toolRisk: ToolRiskLookup | undefined,
  facts: ToolPermissionFacts | undefined,
): GrantCandidate | undefined {
  const { toolName, definition: { id: agentId } } = input;
  if (facts?.defaults?.remember === "never") return undefined;
  if (facts?.defaults?.remember === "scope" && facts.scope?.kind === "directoryPath") {
    if (directory === undefined) return undefined;
    const requestedPath = stringArgument(input.input, facts.scope.argument);
    const selected = stringArgument(input.input, "directory");
    const scopedDirectory = selected ?? directory;
    const validated = validateWorkspacePath(scopedDirectory, requestedPath && isAbsolute(requestedPath) ? relative(scopedDirectory, requestedPath) : requestedPath);
    if (!validated.ok || validated.relativePath === "") return undefined;
    const dir = dirname(validated.relativePath);
    const localScope = dir === "." ? "" : dir;
    const scope = selected || (requestedPath && isAbsolute(requestedPath)) ? resolve(scopedDirectory, localScope) : localScope;
    const place = scope === "" ? "所选授权目录根" : `${scope}${sep}`;
    return { agentId, toolName, kind: "directory", scope, label: `本次对话内允许 ${toolName} 改动 ${place} 下的文件（不含子目录）` };
  }
  if (facts?.defaults?.remember === "scope" && facts.scope?.kind === "origin") {
    const origin = scopedOrigin(facts, input.input);
    return origin ? { agentId, toolName, kind: "origin", scope: origin, label: `本次对话内允许 ${toolName} 读取 ${origin}` } : undefined;
  }
  return toolRisk?.(toolName) === "read"
    ? { agentId, toolName, kind: "tool", scope: "", label: `本次对话内不再询问 ${toolName}` }
    : undefined;
}

const sameGrant = (a: GrantCandidate, b: GrantCandidate) =>
  a.agentId === b.agentId && a.toolName === b.toolName && a.kind === b.kind && a.scope === b.scope;

interface PendingConfirmation {
  approval: PendingToolApproval;
  grant?: GrantCandidate;
  signal: AbortSignal;
  onAbort: () => void;
  resolve: (decision: ToolExecutionDecision) => void;
  reject: (reason: unknown) => void;
  steerSignal?: AbortSignal;
  onSteer?: () => void;
}

export function createToolConfirmation(
  output: Writable,
  options: {
    prompt?: ToolConfirmationPrompt;
    onPendingChange?: (pending: PendingToolApproval | undefined) => void;
    generateId?: () => string;
    directory?: string;
    persistentAuthorizations?: readonly RunAuthorizationInput[];
    toolRisk?: ToolRiskLookup;
    toolPermissions?: ReadonlyMap<string, ToolPermissionFacts>;
    taskTrust?: { trust: TaskTrust; directoryRoots: readonly string[]; isHostShell: (toolName: string) => boolean };
  } = {},
): ToolConfirmation {
  let pending: PendingConfirmation | undefined;
  const blockedThisRun = new Map<string, string>();
  const facts = (toolName: string) => options.toolPermissions?.get(toolName);
  const toolAuthorizable = () => [...(options.toolPermissions?.values() ?? [])].some(declared => declared.defaults?.runAuthorization === "tool");
  let nextRunAuthorization: RunAuthorization | undefined;
  let activeRunAuthorization: RunAuthorization | undefined;
  let nextShellAuthorization = false;
  let activeShellAuthorization = false;
  let activeAutonomy = false;
  let nextWebAuthorization: WebAuthorization | undefined;
  let activeWebAuthorization: WebAuthorization | undefined;
  let rememberedActive = true;
  let nextGrantId = 1;
  const remembered: RememberedGrant[] = [];
  const pendingListeners = new Set<(pending: PendingToolApproval | undefined) => void>();
  const persistentAuthorizations = (options.persistentAuthorizations ?? []).map(rule => normalizeAuthorization(rule, options.directory, facts));

  const trustDecision = (toolName: string, input: unknown, record: boolean): boolean => {
    const bound = options.taskTrust;
    const key = bound?.trust.scopeKey();
    if (!bound || !key) return false;
    const root = fileAllowlistRoot(bound.directoryRoots, input, options.directory, facts(toolName)?.scope);
    if (root) {
      if (record) bound.trust.grantFile(key, root);
      return bound.trust.allowsFile(key, root);
    }
    if (bound.isHostShell(toolName)) {
      const cwd = hostShellCwd(input, options.directory);
      if (!cwd) return false;
      if (record) bound.trust.grantHostShell(key, toolName, cwd);
      return bound.trust.allowsHostShell(key, toolName, cwd);
    }
    if (toolName === "computer_action") {
      const bundle = stringArgument(input, "bundleId");
      if (!bundle) return false;
      if (record) bound.trust.grantComputer(key, bundle);
      return bound.trust.allowsComputer(key, bundle);
    }
    return false;
  };

  const getPending = (): PendingToolApproval | undefined => pending === undefined ? undefined : {
    ...pending.approval,
    ...(pending.approval.remember ? { remember: { ...pending.approval.remember } } : {}),
    ...(pending.approval.reminder ? { reminder: { ...pending.approval.reminder } } : {}),
  };

  const notifyPending = (): void => {
    const current = getPending();
    try { options.onPendingChange?.(current); } catch { /* UI listener cannot decide tool execution. */ }
    for (const listener of pendingListeners) {
      try { listener(current); } catch { /* Leave approval pending for other observers. */ }
    }
  };

  const clearPending = (entry: PendingConfirmation): void => {
    if (pending !== entry) return;
    pending = undefined;
    entry.signal.removeEventListener("abort", entry.onAbort);
    if (entry.onSteer) entry.steerSignal?.removeEventListener("abort", entry.onSteer);
    notifyPending();
  };

  const beforeToolExecute: BeforeToolExecute = input => {
    if (input.signal.aborted) return Promise.reject(abortReason(input.signal));
    if (input.steerSignal?.aborted) return Promise.reject(abortReason(input.steerSignal));
    const toolFacts = facts(input.toolName);
    const declared = toolFacts?.defaults;
    if (declared?.approval === "auto" || declared?.approvalAgents?.includes(input.definition.id) === true) {
      return Promise.resolve({ allow: true });
    }
    const blockedReason = blockedThisRun.get(input.toolName);
    if (blockedReason !== undefined) return Promise.resolve({ allow: false, reason: blockedReason });
    if ((activeAutonomy && declared?.autonomy === "allow") ||
        (activeShellAuthorization && declared?.runAuthorization === "tool") ||
        webAuthorizationAllows(activeWebAuthorization, input, toolFacts) ||
        authorizationAllows(activeRunAuthorization, input, toolFacts) ||
        persistentAuthorizations.some(rule => authorizationAllows(rule, input, toolFacts))) {
      return Promise.resolve({ allow: true });
    }
    const candidate = rememberedActive ? grantCandidate(input, options.directory, options.toolRisk, toolFacts) : undefined;
    if (candidate !== undefined && remembered.some(grant => sameGrant(grant, candidate))) return Promise.resolve({ allow: true });
    if (trustDecision(input.toolName, input.input, false)) return Promise.resolve({ allow: true });
    if (input.onlyAutoApprove === true) {
      return Promise.resolve({ allow: false, reason: "Interactive approval required", approvalRequired: true });
    }
    if (pending !== undefined) throw new Error("Tool confirmation is already pending");

    let resolveDecision!: (decision: ToolExecutionDecision) => void;
    let rejectDecision!: (reason: unknown) => void;
    const decision = new Promise<ToolExecutionDecision>((res, rej) => { resolveDecision = res; rejectDecision = rej; });
    const canOfferRemember = candidate !== undefined && remembered.length < MAX_REMEMBERED_GRANTS;
    let entry!: PendingConfirmation;
    const onAbort = () => { clearPending(entry); rejectDecision(abortReason(input.signal)); };
    entry = {
      approval: {
        approvalId: options.generateId?.() ?? randomUUID(),
        toolCallId: input.toolCallId,
        toolName: input.toolName,
        input: input.input,
        preview: "",
        ...(canOfferRemember ? { remember: { label: candidate.label } } : {}),
      },
      ...(canOfferRemember ? { grant: candidate } : {}),
      signal: input.signal,
      onAbort,
      resolve: resolveDecision,
      reject: rejectDecision,
      ...(input.steerSignal ? {
        steerSignal: input.steerSignal,
        onSteer: () => { clearPending(entry); rejectDecision(abortReason(input.steerSignal!)); },
      } : {}),
    };
    pending = entry;
    input.signal.addEventListener("abort", onAbort, { once: true });
    if (entry.onSteer) entry.steerSignal?.addEventListener("abort", entry.onSteer, { once: true });
    if (input.steerSignal?.aborted) { entry.onSteer?.(); return decision; }
    if (input.signal.aborted) { onAbort(); return decision; }
    notifyPending();

    const writePrompt = (card: ToolConfirmationCard): void => {
      if (pending !== entry) return;
      try {
        const text = typeof card === "string" ? card : card.text;
        entry.approval.preview = text;
        if (typeof card !== "string" && "reminder" in card) entry.approval.reminder = { ...card.reminder };
        if (typeof card !== "string" && "herdr" in card) entry.approval.herdr = structuredClone(card.herdr);
        notifyPending();
        if (pending !== entry) return;
        const remember = entry.approval.remember;
        output.write(remember === undefined
          ? `\n[confirmation] Waiting for y/n; the tool has not run yet.\n${text}`
          : `\n[confirmation] Waiting for y/n/r; the tool has not run yet. r = allow and ${remember.label}.\n${text}`);
      } catch (error) {
        clearPending(entry);
        rejectDecision(error);
      }
    };
    let customPrompt: ToolConfirmationCard | Promise<ToolConfirmationCard | undefined> | undefined;
    try {
      customPrompt = options.prompt?.(input) ?? toolFacts?.confirmation?.(input);
    } catch (error) {
      clearPending(entry);
      rejectDecision(error);
      return decision;
    }
    if (customPrompt instanceof Promise) {
      void customPrompt.then(
        card => writePrompt(card ?? confirmationPrompt(input.toolName, input.input)),
        (error: unknown) => { clearPending(entry); rejectDecision(error); },
      );
    } else {
      writePrompt(customPrompt ?? confirmationPrompt(input.toolName, input.input));
    }
    return decision;
  };

  const resolveApproval = (input: { approvalId: string; decision: "allow" | "deny"; remember?: boolean }): boolean => {
    const entry = pending;
    if (!entry || entry.approval.approvalId !== input.approvalId) return false;
    if (input.remember === true && (input.decision !== "allow" || entry.grant === undefined)) return false;
    if (input.decision === "allow" && entry.approval.preview.trim().length === 0) return false;
    clearPending(entry);
    if (input.decision === "allow") {
      trustDecision(entry.approval.toolName, entry.approval.input, true);
      if (input.remember === true && entry.grant !== undefined && !remembered.some(grant => sameGrant(grant, entry.grant!))) {
        remembered.push({ id: String(nextGrantId++), ...entry.grant });
      }
      entry.resolve({ allow: true });
    } else {
      const denied = entry.approval.toolName;
      for (const blocked of facts(denied)?.denialBlocksForRun ?? []) {
        if (!blockedThisRun.has(blocked)) blockedThisRun.set(blocked, `${denied} was denied in this Run`);
      }
      entry.resolve({ allow: false, reason: "User denied this tool call" });
    }
    return true;
  };

  const handleLine = (line: string): boolean => {
    const entry = pending;
    if (!entry) return false;
    const answer = line.trim().toLowerCase();
    const canRemember = entry.grant !== undefined;
    if (answer !== "y" && answer !== "n" && !(canRemember && answer === "r")) {
      output.write(canRemember
        ? "\nPlease enter y, n or r (allow and remember in this conversation).\nAllow this call? [y/n/r] "
        : "\nPlease enter y or n.\nAllow this call? [y/n] ");
      return true;
    }
    return resolveApproval({
      approvalId: entry.approval.approvalId,
      decision: answer === "n" ? "deny" : "allow",
      ...(answer === "r" ? { remember: true } : {}),
    });
  };

  return {
    beforeToolExecute,
    handleLine,
    getPending,
    resolveApproval,
    subscribePending: listener => { pendingListeners.add(listener); return () => { pendingListeners.delete(listener); }; },
    setPendingAuthorization: rule => { nextRunAuthorization = normalizeAuthorization(rule, options.directory, facts); },
    setPendingShellAuthorization: () => {
      if (!toolAuthorizable()) {
        throw new Error("Shell authorization requires Docker sandbox mode; host shell asks once per working directory in the current task");
      }
      nextShellAuthorization = true;
    },
    setPendingWebAuthorization: origins => {
      if (origins.length === 0) throw new Error("At least one web origin is required");
      nextWebAuthorization = { allowedOrigins: [...new Set(origins.map(normalizeWebOrigin))], lifetime: "run" };
    },
    beginRun: (autonomous = false, source?: "telegram") => {
      activeAutonomy = autonomous;
      rememberedActive = source !== "telegram";
      blockedThisRun.clear();
      activeRunAuthorization = nextRunAuthorization;
      nextRunAuthorization = undefined;
      activeShellAuthorization = toolAuthorizable() && nextShellAuthorization;
      nextShellAuthorization = false;
      activeWebAuthorization = nextWebAuthorization;
      nextWebAuthorization = undefined;
    },
    endRun: () => {
      activeAutonomy = false;
      rememberedActive = true;
      blockedThisRun.clear();
      activeRunAuthorization = undefined;
      activeShellAuthorization = false;
      activeWebAuthorization = undefined;
      nextRunAuthorization = undefined;
      nextShellAuthorization = false;
      nextWebAuthorization = undefined;
      if (pending !== undefined) {
        const entry = pending;
        clearPending(entry);
        entry.reject(new Error("Run authorization ended"));
      }
    },
    snapshot: () => structuredClone({
      autonomousFiles: activeAutonomy,
      fileAuthorizations: [...persistentAuthorizations, ...(activeRunAuthorization ? [activeRunAuthorization] : [])],
      shell: activeShellAuthorization,
      web: activeWebAuthorization ?? null,
      blocked: [...blockedThisRun.keys()],
      remembered: rememberedActive ? remembered : [],
    }),
    listRemembered: () => remembered.map(grant => ({ ...grant })),
    forgetRemembered: id => {
      const index = remembered.findIndex(grant => grant.id === id);
      if (index < 0) return false;
      remembered.splice(index, 1);
      return true;
    },
  };
}
