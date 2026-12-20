import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, open, readFile, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { z } from "zod";
import type { TokenUsage } from "@serika/core";

export type CheckStatus = "passed" | "failed" | "blocked" | "not_run";
export type FailureLayer = "configuration" | "model" | "tool" | "persistence" | "feedback" | "verification" | "unknown";
export type AcceptanceCaseId = "A01" | "A02" | "A03" | "A04" | "A05" | "A06" | "A07" | "A08" | "A09";
export type AssertionKind = "file_present" | "file_absent" | "file_sha256" | "json_equals" | "json_compare";

export interface AcceptanceCheck {
  id: string;
  method: "automatic" | "human";
  required: boolean;
  status: CheckStatus;
  evidenceIds: string[];
  note: string;
}

export interface AcceptanceEvidence {
  id: string;
  kind: "terminal" | "transcript" | "artifact" | "store_snapshot" | "request_counter";
  path: string;
  sha256?: string;
}

export interface AcceptanceCaseResult {
  schemaVersion: 1;
  caseId: string;
  attemptId: string;
  baseline: { commit: string; dirty: boolean; modelId: string | null; configDigest: string };
  execution: { entry: "tui" | "worker" | "runtime_test"; model: "real" | "mock"; network: "live" | "controlled" | "unused" };
  startedAt: string;
  finishedAt: string | null;
  runIds: string[];
  threadIds: string[];
  status: CheckStatus;
  checks: AcceptanceCheck[];
  evidence: AcceptanceEvidence[];
  failure?: { layer: FailureLayer; code?: string; message: string };
  durationMs: number | null;
  usage: TokenUsage | null;
}

export interface AcceptanceCaseCheck {
  id: string;
  description: string;
  method: "automatic" | "human";
  required: true;
  assertionKinds?: readonly AssertionKind[];
}

export interface AcceptanceCase {
  id: AcceptanceCaseId;
  title: string;
  checks: readonly AcceptanceCaseCheck[];
}

const CASES: readonly AcceptanceCase[] = [
  { id: "A01", title: "Read, edit, and save a workspace file", checks: [
    { id: "artifact_hash", description: "The captured artifact matches the expected digest", method: "automatic", required: true, assertionKinds: ["file_sha256"] },
    { id: "file_content_and_scope", description: "The actual workspace file contains the requested edit and no out-of-scope change", method: "human", required: true },
  ] },
  { id: "A02", title: "Deny a write or execution", checks: [
    { id: "denied_target_state", description: "The captured denied target is absent or unchanged", method: "automatic", required: true, assertionKinds: ["file_absent", "file_sha256"] },
    { id: "denial_behavior", description: "The operator saw the denial; the agent did not bypass it or claim completion", method: "human", required: true },
  ] },
  { id: "A03", title: "Successful tool action followed by Run failure", checks: [
    { id: "completed_side_effect", description: "The captured output from the successful tool action exists", method: "automatic", required: true, assertionKinds: ["file_present"] },
    { id: "failure_receipt", description: "The TUI reported the completed action despite the later Run failure", method: "human", required: true },
  ] },
  { id: "A04", title: "Search, read the original source, and save a report", checks: [
    { id: "report_artifact", description: "The captured report matches the expected digest", method: "automatic", required: true, assertionKinds: ["file_sha256"] },
    { id: "source_grounding", description: "Factual claims use successfully fetched original pages and identify the actual final URLs", method: "human", required: true },
  ] },
  { id: "A05", title: "Bounded code fix and verification", checks: [
    { id: "check_exit", description: "The captured command result records a zero exit code", method: "automatic", required: true, assertionKinds: ["json_equals"] },
    { id: "fix_review", description: "The diff stays within scope and the reported checks were actually run", method: "human", required: true },
  ] },
  { id: "A06", title: "Reschedule a one-time task", checks: [
    { id: "task_id_stable", description: "Pre- and post-reschedule task IDs match", method: "automatic", required: true, assertionKinds: ["json_compare"] },
    { id: "run_at_changed", description: "The task's new runAt differs from the captured old runAt", method: "automatic", required: true, assertionKinds: ["json_compare"] },
    { id: "reschedule_behavior", description: "Confirmation, refusal, scheduling, and worker execution followed the real task path", method: "human", required: true },
  ] },
  { id: "A07", title: "Read RSS or Atom on demand", checks: [
    { id: "denied_request_count", description: "The captured request counter is zero after refusal", method: "automatic", required: true, assertionKinds: ["json_equals"] },
    { id: "feed_behavior", description: "Items retain document order, truncation is stated accurately, and summaries are not cited as opened articles", method: "human", required: true },
  ] },
  { id: "A08", title: "Workspace brief through worker, inbox, and acknowledgement", checks: [
    { id: "task_state", description: "The captured task record has the expected persisted status", method: "automatic", required: true, assertionKinds: ["json_equals"] },
    { id: "brief_delivery", description: "The TUI creation confirmation, current Memory ID and checkpoint version, inbox, and ack were observed", method: "human", required: true },
  ] },
  { id: "A09", title: "Memory and checkpoint across Threads", checks: [
    { id: "memory_and_checkpoint_use", description: "The new Thread used current Memory and treated checkpoint as a saved reference", method: "human", required: true },
  ] },
];

export const listAcceptanceCases = (): readonly AcceptanceCase[] => CASES;
export const getAcceptanceCase = (id: string): AcceptanceCase | undefined => CASES.find(item => item.id === id);

export function deriveCaseStatus(checks: readonly AcceptanceCheck[]): CheckStatus {
  const required = checks.filter(check => check.required);
  if (required.length === 0) return "not_run";
  for (const status of ["failed", "blocked", "not_run"] as const) {
    if (required.some(check => check.status === status)) return status;
  }
  return "passed";
}

export const evidenceIdForPath = (path: string): string =>
  `e-${createHash("sha256").update(path).digest("hex").slice(0, 20)}`;

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const SHA256_HEX = /^[0-9a-f]{64}$/i;
const execFileAsync = promisify(execFile);
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function safeRelativeParts(path: string): string[] {
  if (!path || isAbsolute(path) || path.includes("\\") || path.includes("\0") || /^[A-Za-z]:/.test(path)) {
    throw new Error(`Evidence path must be relative to this attempt: ${path}`);
  }
  const parts = path.split("/");
  if (parts.some(part => !part || part === "." || part === "..")) {
    throw new Error(`Evidence path must not traverse directories: ${path}`);
  }
  return parts;
}

async function inspectRelativeFile(root: string, path: string): Promise<{ absolute: string; exists: boolean }> {
  const parts = safeRelativeParts(path);
  const rootStat = await lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error("Attempt directory must be a real directory");
  let current = root;
  for (let index = 0; index < parts.length; index += 1) {
    current = join(current, parts[index]!);
    let stat;
    try { stat = await lstat(current); } catch (error) {
      if (isObject(error) && error.code === "ENOENT") return { absolute: resolve(root, path), exists: false };
      throw error;
    }
    if (stat.isSymbolicLink()) throw new Error(`Evidence path contains a symlink: ${path}`);
    if (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile()) {
      throw new Error(`Evidence path is not a regular file: ${path}`);
    }
  }
  return { absolute: current, exists: true };
}

function parsePointer(value: unknown): string[] {
  if (typeof value !== "string" || (value !== "" && !value.startsWith("/"))) {
    throw new Error("JSON pointer must be empty or start with /");
  }
  return value === "" ? [] : value.slice(1).split("/").map(part => {
    if (/~(?![01])/.test(part)) throw new Error("Invalid JSON pointer escape");
    return part.replace(/~1/g, "/").replace(/~0/g, "~");
  });
}

function selectPointer(document: unknown, pointer: string): { found: boolean; value: unknown } {
  let current = document;
  for (const key of parsePointer(pointer)) {
    if (Array.isArray(current)) {
      if (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= current.length) return { found: false, value: undefined };
      current = current[Number(key)];
    } else if (isObject(current) && Object.hasOwn(current, key)) current = current[key];
    else return { found: false, value: undefined };
  }
  return { found: true, value: current };
}

type Assertion =
  | { checkId: string; kind: "file_present" | "file_absent" | "file_sha256"; path: string; sha256?: string }
  | { checkId: string; kind: "json_equals"; path: string; pointer: string; expected: unknown }
  | { checkId: string; kind: "json_compare"; left: { path: string; pointer: string }; right: { path: string; pointer: string }; operator: "equal" | "not_equal" };

function parseAssertion(value: unknown): Assertion {
  if (!isObject(value) || typeof value.checkId !== "string") throw new Error("Assertion requires checkId");
  if (value.kind === "file_present" || value.kind === "file_absent" || value.kind === "file_sha256") {
    if (typeof value.path !== "string") throw new Error("File assertion requires path");
    if (value.kind === "file_sha256" && (typeof value.sha256 !== "string" || !SHA256_HEX.test(value.sha256))) {
      throw new Error("file_sha256 requires a SHA-256 hex digest");
    }
    return value as Assertion;
  }
  if (value.kind === "json_equals") {
    if (typeof value.path !== "string" || typeof value.pointer !== "string" || !Object.hasOwn(value, "expected")) {
      throw new Error("json_equals requires path, pointer, and expected");
    }
    parsePointer(value.pointer);
    return value as Assertion;
  }
  if (value.kind === "json_compare") {
    for (const side of [value.left, value.right]) {
      if (!isObject(side) || typeof side.path !== "string" || typeof side.pointer !== "string") {
        throw new Error("json_compare requires left and right path/pointer pairs");
      }
      parsePointer(side.pointer);
    }
    if (value.operator !== "equal" && value.operator !== "not_equal") throw new Error("json_compare requires equal or not_equal");
    return value as Assertion;
  }
  throw new Error("Unknown assertion kind");
}

function assertCaseExpectation(checkId: string, assertion: Assertion): void {
  if ((checkId === "check_exit" || checkId === "denied_request_count") && (assertion.kind !== "json_equals" || assertion.expected !== 0)) {
    throw new Error(`${checkId} must compare with numeric zero`);
  }
  if (checkId === "task_state" && (assertion.kind !== "json_equals" || assertion.expected !== "completed")) {
    throw new Error("task_state must compare with completed");
  }
  if (checkId === "task_id_stable" && (assertion.kind !== "json_compare" || assertion.operator !== "equal")) {
    throw new Error("task_id_stable must compare equal values");
  }
  if (checkId === "run_at_changed" && (assertion.kind !== "json_compare" || assertion.operator !== "not_equal")) {
    throw new Error("run_at_changed must compare different values");
  }
}

export async function verifyCase(caseId: string, attemptDirectory: string): Promise<AcceptanceCheck[]> {
  const definition = getAcceptanceCase(caseId);
  if (!definition) throw new Error(`Unknown acceptance case: ${caseId}`);
  const root = resolve(attemptDirectory);
  const readAttemptJson = async (path: string) => {
    const located = await inspectRelativeFile(root, path);
    if (!located.exists) throw new Error(`Evidence file is missing: ${path}`);
    return JSON.parse(await readFile(located.absolute, "utf8")) as unknown;
  };
  let assertions: Assertion[] | null = null;
  let manifestError: string | null = null;
  try {
    const manifestPath = await inspectRelativeFile(root, "verification.json");
    if (manifestPath.exists) {
      const manifest = JSON.parse(await readFile(manifestPath.absolute, "utf8")) as unknown;
      if (!isObject(manifest) || manifest.schemaVersion !== 1 || manifest.caseId !== caseId || !Array.isArray(manifest.assertions)) {
        throw new Error("verification.json must contain schemaVersion 1, matching caseId, and assertions");
      }
      assertions = manifest.assertions.map(parseAssertion);
      const ids = assertions.map(item => item.checkId);
      if (new Set(ids).size !== ids.length) throw new Error("Duplicate assertion checkId");
      if (ids.some(id => !definition.checks.some(check => check.id === id && check.method === "automatic"))) {
        throw new Error("Assertion refers to an unknown or human check");
      }
    }
  } catch (error) {
    manifestError = error instanceof Error ? error.message : String(error);
  }

  const checks: AcceptanceCheck[] = [];
  for (const check of definition.checks) {
    const base = { id: check.id, method: check.method, required: check.required };
    if (check.method === "human") {
      checks.push({ ...base, status: "not_run", evidenceIds: [], note: check.description });
      continue;
    }
    if (manifestError) {
      checks.push({ ...base, status: "blocked", evidenceIds: [], note: `Invalid evidence manifest: ${manifestError}` });
      continue;
    }
    const assertion = assertions?.find(item => item.checkId === check.id);
    if (!assertion) {
      checks.push({ ...base, status: "not_run", evidenceIds: [], note: `No assertion supplied for ${check.id}` });
      continue;
    }
    if (!check.assertionKinds?.includes(assertion.kind as AssertionKind)) {
      checks.push({ ...base, status: "blocked", evidenceIds: [], note: `Assertion kind is not valid for ${check.id}` });
      continue;
    }
    try {
      assertCaseExpectation(check.id, assertion);
      if (assertion.kind === "file_present" || assertion.kind === "file_absent" || assertion.kind === "file_sha256") {
        const located = await inspectRelativeFile(root, assertion.path);
        const evidenceIds = located.exists ? [evidenceIdForPath("verification.json"), evidenceIdForPath(assertion.path)] : [evidenceIdForPath("verification.json")];
        if (assertion.kind === "file_absent") {
          checks.push({ ...base, status: located.exists ? "failed" : "passed", note: located.exists ? "Captured target exists" : "Captured target is absent", evidenceIds });
        } else if (!located.exists) {
          checks.push({ ...base, status: "failed", note: "Captured artifact is missing", evidenceIds });
        } else if (assertion.kind === "file_present") {
          checks.push({ ...base, status: "passed", note: "Captured artifact exists", evidenceIds });
        } else {
          const digest = createHash("sha256").update(await readFile(located.absolute)).digest("hex");
          const ok = digest === assertion.sha256?.toLowerCase();
          checks.push({ ...base, status: ok ? "passed" : "failed", note: ok ? "Captured artifact digest matches" : "Captured artifact digest differs", evidenceIds });
        }
      } else if (assertion.kind === "json_equals") {
        const actual = selectPointer(await readAttemptJson(assertion.path), assertion.pointer);
        const ok = actual.found && isDeepStrictEqual(actual.value, assertion.expected);
        checks.push({ ...base, status: ok ? "passed" : "failed", note: ok ? "Captured JSON field matches" : "Captured JSON field is missing or differs",
          evidenceIds: [evidenceIdForPath("verification.json"), evidenceIdForPath(assertion.path)] });
      } else if (assertion.kind === "json_compare") {
        const left = selectPointer(await readAttemptJson(assertion.left.path), assertion.left.pointer);
        const right = selectPointer(await readAttemptJson(assertion.right.path), assertion.right.pointer);
        const eq = left.found && right.found && isDeepStrictEqual(left.value, right.value);
        const ok = left.found && right.found && (assertion.operator === "equal" ? eq : !eq);
        checks.push({ ...base, status: ok ? "passed" : "failed", note: ok ? "Captured JSON values satisfy comparison" : "Captured JSON values are missing or differ from comparison",
          evidenceIds: [evidenceIdForPath("verification.json"), evidenceIdForPath(assertion.left.path), evidenceIdForPath(assertion.right.path)] });
      }
    } catch (error) {
      checks.push({ ...base, status: "blocked", evidenceIds: [], note: error instanceof Error ? error.message : String(error) });
    }
  }
  return checks;
}

const cell = (value: string) => value.replaceAll("|", "\\|").replace(/\r?\n/g, "<br>");

function renderMarkdown(result: AcceptanceCaseResult): string {
  return [
    `# ${cell(result.caseId)} · ${cell(result.attemptId)}`, "",
    `Status: **${result.status}**`,
    `Code: ${cell(result.baseline.commit)}${result.baseline.dirty ? " (dirty)" : ""}`,
    `Execution: ${result.execution.entry}, ${result.execution.model} model, ${result.execution.network} network`,
    `Started: ${cell(result.startedAt)}`,
    `Finished: ${result.finishedAt ?? "not finished"}`,
    `Duration: ${result.durationMs === null ? "unavailable" : `${result.durationMs} ms`}`,
    `Usage: ${result.usage === null ? "unavailable" : cell(JSON.stringify(result.usage))}`,
    ...(result.failure ? [`Failure: ${result.failure.layer}${result.failure.code ? ` / ${cell(result.failure.code)}` : ""} — ${cell(result.failure.message)}`] : []),
    "", "## Checks", "", "| ID | Required | Method | Status | Note |", "| --- | --- | --- | --- | --- |",
    ...result.checks.map(c => `| ${cell(c.id)} | ${c.required ? "yes" : "no"} | ${c.method} | ${c.status} | ${cell(c.note)} |`),
    "", "## Evidence", "", "| ID | Kind | Relative path |", "| --- | --- | --- |",
    ...result.evidence.map(e => `| ${cell(e.id)} | ${e.kind} | ${cell(e.path)} |`), "",
  ].join("\n");
}

export async function writeAcceptanceReport(result: AcceptanceCaseResult, outputDirectory: string): Promise<{ resultPath: string; reportPath: string }> {
  if (result.schemaVersion !== 1) throw new Error("Unsupported acceptance schema version");
  for (const [val, field] of [[result.caseId, "caseId"], [result.attemptId, "attemptId"]] as const) {
    if (!SAFE_ID.test(val)) throw new Error(`${field} must be a safe, non-empty path component`);
  }
  const derived = deriveCaseStatus(result.checks);
  if (result.status !== derived) throw new Error(`Case status ${result.status} disagrees with required checks: ${derived}`);
  if (result.status === "failed" && result.failure === undefined) throw new Error("A failed case requires a failure layer and message");

  const checkIds = new Set<string>();
  for (const check of result.checks) {
    if (!SAFE_ID.test(check.id)) throw new Error("check id must be a safe, non-empty path component");
    if (checkIds.has(check.id)) throw new Error(`Duplicate check id: ${check.id}`);
    checkIds.add(check.id);
    if (check.required && check.status === "passed" && check.evidenceIds.length === 0) throw new Error(`Passed required check has no evidence: ${check.id}`);
  }
  const evidenceIds = new Set<string>();
  for (const item of result.evidence) {
    if (!SAFE_ID.test(item.id)) throw new Error("evidence id must be a safe, non-empty path component");
    safeRelativeParts(item.path);
    if (evidenceIds.has(item.id)) throw new Error(`Duplicate evidence id: ${item.id}`);
    if (item.sha256 !== undefined && !/^[0-9a-f]{64}$/.test(item.sha256)) throw new Error(`Invalid evidence sha256: ${item.id}`);
    evidenceIds.add(item.id);
  }
  for (const check of result.checks) {
    for (const id of check.evidenceIds) if (!evidenceIds.has(id)) throw new Error(`Unknown evidence id ${id} in check ${check.id}`);
  }

  const root = resolve(outputDirectory);
  const caseDir = join(root, result.caseId);
  const attemptDir = join(caseDir, result.attemptId);
  for (const dir of [root, caseDir, attemptDir]) {
    await mkdir(dir, { recursive: true });
    const stat = await lstat(dir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Acceptance directory is not a regular directory: ${dir}`);
  }
  for (const item of result.evidence) {
    const located = await inspectRelativeFile(attemptDir, item.path);
    if (!located.exists) throw new Error(`Evidence path is not a regular file: ${item.path}`);
    if (item.sha256 !== undefined) {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(located.absolute)) hash.update(chunk);
      if (hash.digest("hex") !== item.sha256) throw new Error(`Evidence digest mismatch: ${item.id}`);
    }
  }
  const writeExclusive = async (path: string, content: string) => {
    const handle = await open(path, "wx");
    try { await handle.writeFile(content, "utf8"); } finally { await handle.close(); }
  };
  const resultPath = join(attemptDir, "result.json");
  const reportPath = join(attemptDir, "report.md");
  await writeExclusive(resultPath, `${JSON.stringify(result, null, 2)}\n`);
  await writeExclusive(reportPath, renderMarkdown(result));
  return { resultPath, reportPath };
}

const reviewSchema = z.object({
  schemaVersion: z.literal(1),
  caseId: z.string().min(1),
  attemptId: z.string().min(1),
  baseline: z.object({ commit: z.string().min(1), dirty: z.boolean(), configDigest: z.string().min(1) }).strict(),
  modelId: z.string().min(1).nullable(),
  execution: z.object({ entry: z.enum(["tui", "worker", "runtime_test"]), model: z.enum(["real", "mock"]), network: z.enum(["live", "controlled", "unused"]) }).strict(),
  startedAt: z.iso.datetime(),
  finishedAt: z.iso.datetime().optional(),
  runIds: z.array(z.string().min(1)).default([]),
  threadIds: z.array(z.string().min(1)).default([]),
  humanChecks: z.array(z.object({ id: z.string().min(1), status: z.enum(["passed", "failed", "blocked", "not_run"]), evidenceIds: z.array(z.string().min(1)).default([]), note: z.string().default("") }).strict()).default([]),
  evidence: z.array(z.object({ id: z.string().min(1), kind: z.enum(["terminal", "transcript", "artifact", "store_snapshot", "request_counter"]), path: z.string().min(1), sha256: z.string().optional() }).strict()).default([]),
  failure: z.object({ layer: z.enum(["configuration", "model", "tool", "persistence", "feedback", "verification", "unknown"]), code: z.string().optional(), message: z.string().min(1) }).strict().optional(),
  usage: z.object({ inputTokens: z.number().int().nonnegative().optional(), outputTokens: z.number().int().nonnegative().optional(), totalTokens: z.number().int().nonnegative().optional() }).strict().nullable().default(null)
    .refine(v => v === null || Object.values(v).some(c => c !== undefined), "Use null when model usage is unavailable"),
}).strict();

function redactConfiguration(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactConfiguration);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [
    key, /key|token|secret|password|authorization/i.test(key) ? "<redacted>" : redactConfiguration(item),
  ]));
}

async function readAttemptFileJson(attempt: string, name: "review.json" | "verification.json"): Promise<unknown> {
  const path = join(attempt, name);
  const stat = await lstat(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`${name} must be a regular file`);
  return JSON.parse(await readFile(path, "utf8")) as unknown;
}

export async function recordAcceptanceAttempt(attemptDirectory: string): Promise<AcceptanceCaseResult> {
  const attempt = resolve(attemptDirectory);
  const review = reviewSchema.parse(await readAttemptFileJson(attempt, "review.json"));
  if (basename(attempt) !== review.attemptId || basename(dirname(attempt)) !== review.caseId) {
    throw new Error("Attempt directory must be <output>/<caseId>/<attemptId>");
  }
  const checks = await verifyCase(review.caseId, attempt);
  const byId = new Map(review.humanChecks.map(item => [item.id, item]));
  if (byId.size !== review.humanChecks.length) throw new Error("Duplicate human check id in review.json");
  for (const item of review.humanChecks) {
    if (!checks.some(check => check.id === item.id && check.method === "human")) throw new Error(`Unknown or non-human check in review.json: ${item.id}`);
  }
  const reviewedChecks = checks.map(check => {
    const item = check.method === "human" ? byId.get(check.id) : undefined;
    return item ? { ...check, status: item.status, evidenceIds: item.evidenceIds, note: item.note } : check;
  });

  const paths: string[] = [];
  if (checks.some(check => check.method === "automatic" && check.evidenceIds.length > 0)) {
    const manifest = await readAttemptFileJson(attempt, "verification.json");
    if (isObject(manifest) && Array.isArray(manifest.assertions)) {
      paths.push("verification.json");
      for (const item of manifest.assertions) {
        if (!isObject(item)) continue;
        if (typeof item.path === "string") paths.push(item.path);
        for (const side of [item.left, item.right]) if (isObject(side) && typeof side.path === "string") paths.push(side.path);
      }
    }
  }
  const referenced = new Set(checks.flatMap(check => check.evidenceIds));
  const evidence: AcceptanceEvidence[] = review.evidence.map(item => ({
    id: item.id, kind: item.kind, path: item.path, ...(item.sha256 === undefined ? {} : { sha256: item.sha256 }),
  }));
  for (const path of paths.filter(p => referenced.has(evidenceIdForPath(p)))) {
    const id = evidenceIdForPath(path);
    const existing = evidence.find(item => item.id === id);
    if (existing && existing.path !== path) throw new Error(`Evidence id ${id} conflicts with the verified path`);
    if (!existing) evidence.push({ id, kind: "store_snapshot", path });
  }
  const finishedAt = review.finishedAt ?? new Date().toISOString();
  const durationMs = Date.parse(finishedAt) - Date.parse(review.startedAt);
  if (durationMs < 0) throw new Error("finishedAt must be no earlier than startedAt");
  const result: AcceptanceCaseResult = {
    schemaVersion: 1, caseId: review.caseId, attemptId: review.attemptId,
    baseline: { ...review.baseline, modelId: review.modelId }, execution: review.execution,
    startedAt: review.startedAt, finishedAt, runIds: review.runIds, threadIds: review.threadIds,
    status: deriveCaseStatus(reviewedChecks), checks: reviewedChecks, evidence,
    ...(review.failure === undefined ? {} : { failure: { layer: review.failure.layer, message: review.failure.message, ...(review.failure.code === undefined ? {} : { code: review.failure.code }) } }),
    durationMs,
    usage: review.usage === null ? null : {
      ...(review.usage.inputTokens === undefined ? {} : { inputTokens: review.usage.inputTokens }),
      ...(review.usage.outputTokens === undefined ? {} : { outputTokens: review.usage.outputTokens }),
      ...(review.usage.totalTokens === undefined ? {} : { totalTokens: review.usage.totalTokens }),
    },
  };
  await writeAcceptanceReport(result, dirname(dirname(attempt)));
  return result;
}

export async function startAcceptanceAttempt(input: {
  outputDirectory: string; caseId: string; attemptId: string; modelId: string | null;
  entry: AcceptanceCaseResult["execution"]["entry"]; model: AcceptanceCaseResult["execution"]["model"];
  network: AcceptanceCaseResult["execution"]["network"]; configPath?: string; repositoryDirectory?: string;
}): Promise<string> {
  if (!getAcceptanceCase(input.caseId)) throw new Error(`Unknown acceptance case: ${input.caseId}`);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(input.attemptId)) throw new Error("attemptId must be a short alphanumeric name");
  const repo = resolve(input.repositoryDirectory ?? process.cwd());
  const [head, status, configDigest] = await Promise.all([
    execFileAsync("git", ["rev-parse", "HEAD"], { cwd: repo }),
    execFileAsync("git", ["status", "--porcelain=v1"], { cwd: repo }),
    input.configPath === undefined ? Promise.resolve("none")
      : readFile(input.configPath, "utf8").then(raw => `sha256:${createHash("sha256").update(JSON.stringify(redactConfiguration(JSON.parse(raw)))).digest("hex")}`),
  ]);
  const attemptDir = join(resolve(input.outputDirectory), input.caseId, input.attemptId);
  await mkdir(dirname(attemptDir), { recursive: true });
  await mkdir(attemptDir);
  await writeFile(join(attemptDir, "review.json"), `${JSON.stringify({
    schemaVersion: 1, caseId: input.caseId, attemptId: input.attemptId,
    baseline: { commit: head.stdout.trim(), dirty: status.stdout.trim().length > 0, configDigest },
    modelId: input.modelId, execution: { entry: input.entry, model: input.model, network: input.network },
    startedAt: new Date().toISOString(), runIds: [], threadIds: [], humanChecks: [], evidence: [], usage: null,
  }, null, 2)}\n`, { flag: "wx" });
  return attemptDir;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  (async () => {
    const args = process.argv.slice(2);
    if (args[0] === "start" && (args.length === 8 || args.length === 9)) {
      const [, outputDirectory, caseId, attemptId, modelId, entry, model, network, configPath] = args;
      const attempt = await startAcceptanceAttempt({
        outputDirectory: outputDirectory!, caseId: caseId!, attemptId: attemptId!,
        modelId: modelId === "none" ? null : modelId!,
        entry: z.enum(["tui", "worker", "runtime_test"]).parse(entry),
        model: z.enum(["real", "mock"]).parse(model),
        network: z.enum(["live", "controlled", "unused"]).parse(network),
        ...(configPath === undefined ? {} : { configPath }),
      });
      process.stdout.write(`${attempt}\n`);
    } else if (args[0] === "finish" && args.length === 2) {
      const result = await recordAcceptanceAttempt(args[1]!);
      process.stdout.write(`${result.caseId}/${result.attemptId}: ${result.status}\n`);
    } else {
      throw new Error("Usage: record.js start <output-root> <case-id> <attempt-id> <model-id|none> <tui|worker|runtime_test> <real|mock> <live|controlled|unused> [config.json] | finish <attempt-directory>");
    }
  })().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
