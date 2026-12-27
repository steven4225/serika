import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import { matchesFileWritePath, readFileWriteReceipt, hasMatchingFileReadback, type ExecutionRecordStore, type ExecutionRunRecord } from "./execution-record-store.js";
import { rejectSymlinkComponents, validateWorkspacePath } from "./workspace-path.js";
import { READ_FILE_MAX_BYTES } from "./read-file.js";
import type { WorkTask, AcceptanceStatus, WorkTaskEvidence } from "./work-task-store.js";
import { invalidatesTaskTest, matchesTaskTestCommand, resolveToolShellCommand, type ResolveRecipeCommand, type TaskShellCommand, type TaskTestToolInfo } from "./work-task-shell-evidence.js";

export interface VerificationEnvironment {
  workspaceRoot: string | undefined;
  executionRecords: ExecutionRecordStore;
  toolMetadata?: ((toolName: string) => TaskTestToolInfo | undefined) | undefined;
  resolveRecipeCommand?: ResolveRecipeCommand | undefined;
}

export interface LoadCleanRunSuffixInput {
  executionRecords: Pick<ExecutionRecordStore, "getRun">;
  task: WorkTask;
  runningRun?: { runId: string; signal: AbortSignal } | undefined;
}

function isOwnedCleanRun(task: WorkTask, run: ExecutionRunRecord, expectedRunId: string): boolean {
  return run.runId === expectedRunId &&
    run.threadId === task.threadId &&
    run.workTaskId === task.id &&
    run.phase === "primary" &&
    task.runIds.includes(run.runId) &&
    run.status !== "interrupted" &&
    !run.tools.some((tool) => tool.status === "unknown");
}

/** Walks backwards from latestRun along task.runIds and stops before any missing, foreign, running, interrupted, or unknown Run. */
export async function loadCleanRunSuffix(
  input: LoadCleanRunSuffixInput,
): Promise<{ ok: true; runs: ExecutionRunRecord[] } | { ok: false; reason: "missing_latest" | "invalid_latest" }> {
  const { executionRecords, task, runningRun } = input;
  const latestRunId = task.runIds.at(-1);
  const latestRun = latestRunId === undefined
    ? null
    : await executionRecords.getRun(task.threadId, latestRunId);
  if (latestRun === undefined || latestRun === null) return { ok: false, reason: "missing_latest" };
  if (
    !isOwnedCleanRun(task, latestRun, latestRunId!) ||
    (runningRun !== undefined && runningRun.runId !== latestRun.runId) ||
    (latestRun.status === "running" && runningRun?.runId !== latestRun.runId)
  ) {
    return { ok: false, reason: "invalid_latest" };
  }
  const cleanRuns: ExecutionRunRecord[] = [latestRun];
  for (let i = task.runIds.length - 2; i >= 0; i -= 1) {
    const prevRunId = task.runIds[i]!;
    const prevRun = await executionRecords.getRun(task.threadId, prevRunId);
    if (prevRun === undefined || prevRun === null) break;
    if (!isOwnedCleanRun(task, prevRun, prevRunId) || prevRun.status === "running") break;
    cleanRuns.push(prevRun);
  }
  cleanRuns.reverse();
  return { ok: true, runs: cleanRuns };
}

export async function verifyAutomaticCriterion(
  app: VerificationEnvironment,
  task: WorkTask,
  criterion: WorkTask["acceptance"][number],
  runningRun?: { runId: string; signal: AbortSignal },
): Promise<{ status: AcceptanceStatus; evidence: WorkTaskEvidence[]; note: string }> {
  const now = new Date().toISOString();
  const suffix = await loadCleanRunSuffix({ executionRecords: app.executionRecords, task, runningRun });
  if (!suffix.ok) {
    return suffix.reason === "missing_latest"
      ? { status: "blocked", evidence: [], note: "No task-owned Run receipt is available for this delivery." }
      : { status: "blocked", evidence: [], note: "The latest task Run contains a missing, foreign, interrupted, or unknown receipt that requires review." };
  }
  const timeline = suffix.runs.flatMap((run) => run.tools.map((tool) => ({ runId: run.runId, tool })));
  if (criterion.verification.kind === "shell_exit_zero") {
    let matchIndex = -1;
    let matchedCommand: TaskShellCommand | null = null;
    for (let i = timeline.length - 1; i >= 0; i -= 1) {
      const command = await resolveToolShellCommand(timeline[i]!.tool, app.resolveRecipeCommand);
      if (command !== null && matchesTaskTestCommand(task, criterion, command)) {
        matchIndex = i;
        matchedCommand = command;
        break;
      }
    }
    const matching = matchIndex >= 0 ? timeline[matchIndex]! : undefined;
    const succeeded = matching !== undefined && matchedCommand !== null &&
      matching.tool.status === "completed" && matching.tool.shell?.exitCode === 0 &&
      !matching.tool.inputTruncated && !matching.tool.resultTruncated &&
      matching.tool.shell.timedOut === false && matching.tool.shell.cancelled === false &&
      !timeline.slice(matchIndex + 1).some((item) => invalidatesTaskTest(item.tool, app.toolMetadata));
    return matching === undefined || matchedCommand === null || !succeeded
      ? { status: "failed", evidence: [], note: "No matching successful Shell receipt after the latest potentially mutating file, Shell or computer action was found. Run the required tests last; use the supplied test batch for multiple checks." }
      : {
          status: "passed",
          evidence: [{ id: randomUUID(), kind: "tool", runId: matching.runId,
            toolCallId: matching.tool.toolCallId,
            toolName: matching.tool.toolName === "recipe_run" ? "recipe_run" : "shell_exec",
            ...matchedCommand,
            verifiedAt: now, outcome: "succeeded" }],
          note: "Matched a contiguous clean Run's exact, untruncated Shell or verified recipe command and cwd with exitCode 0 and no timeout or cancellation.",
        };
  }
  if (criterion.verification.kind === "artifact_exists") {
    if (app.workspaceRoot === undefined) return { status: "blocked", evidence: [], note: "No workspace is configured." };
    const requested = criterion.verification.path;
    const path = validateWorkspacePath(app.workspaceRoot, requested);
    if (!path.ok) return { status: "failed", evidence: [], note: path.message };
    const matchingWrite = timeline.filter((entry) => matchesFileWritePath(entry.tool, requested)).at(-1);
    const written = matchingWrite === undefined ? undefined : readFileWriteReceipt(matchingWrite.tool, requested);
    if (matchingWrite === undefined || written === undefined) {
      return { status: "failed", evidence: [], note: "No matching successful write/edit receipt belongs to this WorkTask." };
    }
    try {
      if (await rejectSymlinkComponents(app.workspaceRoot, path.relativePath, runningRun?.signal ?? new AbortController().signal)) {
        return { status: "failed", evidence: [], note: "Artifact path contains a symbolic link." };
      }
      const stats = await lstat(path.target);
      if (!stats.isFile()) return { status: "failed", evidence: [], note: "Artifact is not a regular file." };
      if (stats.size > 8 * 1024 * 1024) {
        return { status: "blocked", evidence: [], note: "Artifact exceeds the 8 MiB verification limit." };
      }
      if (criterion.verification.requireReadback === true && stats.size > READ_FILE_MAX_BYTES) {
        return { status: "blocked", evidence: [], note: "Artifact exceeds the read_file limit; full readback cannot be verified with the available tool. Split the artifact or revise the contract explicitly." };
      }
      const content = await readFile(path.target, runningRun === undefined ? {} : { signal: runningRun.signal });
      const digest = createHash("sha256").update(content).digest("hex");
      if ((written.sha256 !== null && digest !== written.sha256) ||
          (written.bytes !== null && content.length !== written.bytes)) {
        return { status: "failed", evidence: [], note: "Artifact content no longer matches the successful file write receipt." };
      }
      if (criterion.verification.requireReadback === true) {
        const flatTools = timeline.map((entry) => entry.tool);
        if (!hasMatchingFileReadback(flatTools, matchingWrite.tool, requested, digest, content.length)) {
          return { status: "failed", evidence: [], note: "Missing successful read_file after the latest write/edit with content matching the current artifact. Read back this file before finishing." };
        }
      }
      return {
        status: "passed",
        evidence: [{ id: randomUUID(), kind: "artifact", runId: matchingWrite.runId,
          toolCallId: matchingWrite.tool.toolCallId, path: path.relativePath,
          sha256: digest, verifiedAt: now }],
        note: written.sha256 === null
          ? "Artifact currently exists as a regular non-symlink file and matches a complete legacy task write/edit receipt."
          : "Artifact path, byte count and SHA-256 match the latest task-owned compact file write receipt.",
      };
    } catch {
      return { status: "failed", evidence: [], note: "Artifact could not be read from the current workspace." };
    }
  }
  return { status: "blocked", evidence: [], note: "Human acceptance must be recorded explicitly." };
}
