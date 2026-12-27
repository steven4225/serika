import type { ExecutionToolRecord } from "./execution-record-store.js";
import type { AcceptanceCriterion, WorkTask } from "./work-task-store.js";

export interface TaskShellCommand { command: string; cwd: string }
const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;

/** One approved invocation for all required tests. No inferred read-only Shell commands. */
export function workTaskTestBatch(task: Pick<WorkTask, "acceptance">): TaskShellCommand | null {
  const checks = task.acceptance.filter(item => item.required && item.method === "automatic")
    .flatMap(item => item.verification.kind === "shell_exit_zero" ? [item.verification] : []);
  const unique = checks.filter((item, index) => checks.findIndex(other => other.command === item.command && other.cwd === item.cwd) === index);
  if (unique.length < 2 || unique.some(item => item.cwd !== unique[0]!.cwd || item.command.includes("\0"))) return null;
  // Separate shells preserve each command's syntax/exit semantics; && stops on any failure.
  // Keep the original cwd at the tool boundary so path/symlink/sandbox checks still apply.
  const command = unique.map(item => `/bin/sh -c ${quote(item.command)}`).join(" &&\n");
  if (Buffer.byteLength(command) > 1024) return null; // Existing evidence contract, never truncate.
  return { command, cwd: unique[0]!.cwd };
}

export function matchesTaskTestCommand(task: Pick<WorkTask, "acceptance">, criterion: AcceptanceCriterion, input: TaskShellCommand): boolean {
  if (criterion.verification.kind !== "shell_exit_zero") return false;
  if (input.command === criterion.verification.command && input.cwd === criterion.verification.cwd) return true;
  const batch = criterion.required ? workTaskTestBatch(task) : null;
  return batch !== null && input.command === batch.command && input.cwd === batch.cwd;
}

export interface TaskTestToolInfo {
  readonly risk?: string;
  readonly idempotent?: boolean;
}

/** Built-in tools that are strictly read-only and idempotent when live registry metadata is absent. */
export const BUILTIN_READ_ONLY_IDEMPOTENT_TOOLS = new Set([
  "add",
  "capability_status",
  "memory_read",
  "history_search",
  "history_read",
  "read_file",
  "list_directory",
  "search_files",
  "herdr_pi_discover",
  "herdr_pi_read",
  "computer_check",
  "computer_observe",
  "web_fetch",
  "web_search",
  "feed_read",
  "pomodoro_status",
  "todoist_list_tasks",
  "checkpoint_prepare",
  "checkpoint_get",
  "recipe_list",
  "task_list",
  "task_get",
  "task_repeat_list",
  "task_repeat_get",
  "thread_list",
]);

/** Any dispatched non-read-only or non-idempotent call may mutate state even when it fails. Denied/not-started calls have no effect. */
export function invalidatesTaskTest(
  tool: ExecutionToolRecord,
  toolMetadata?: (toolName: string) => TaskTestToolInfo | undefined,
): boolean {
  if (tool.status === "not_started") return false;
  if ((tool.status === "failed" || tool.status === "requested") && tool.startedAt === null) return false;
  const info = toolMetadata?.(tool.toolName);
  if (info !== undefined) return info.risk !== "read" || info.idempotent !== true;
  return !BUILTIN_READ_ONLY_IDEMPOTENT_TOOLS.has(tool.toolName);
}

export function shellCommand(tool: ExecutionToolRecord): TaskShellCommand | null {
  if (tool.toolName !== "shell_exec" || tool.inputTruncated || tool.inputPreview === null) return null;
  try {
    const input = JSON.parse(tool.inputPreview) as Record<string, unknown> | null;
    if (!input || typeof input.command !== "string" || (input.cwd !== undefined && typeof input.cwd !== "string")) return null;
    return { command: input.command, cwd: (input.cwd as string | undefined) ?? "." };
  } catch { return null; }
}

const RECIPE_ID_PATTERN = /^[a-z][a-z0-9-]{0,47}$/;
const RECIPE_HASH_PATTERN = /^[a-f0-9]{64}$/;

export interface RecipeRunInput {
  readonly id: string;
  readonly expectedHash: string;
}

export type ResolveRecipeCommand = (
  input: RecipeRunInput,
) => Promise<TaskShellCommand | null> | TaskShellCommand | null;

export function recipeRunInput(tool: ExecutionToolRecord): RecipeRunInput | null {
  if (tool.toolName !== "recipe_run" || tool.inputTruncated || tool.inputPreview === null) return null;
  try {
    const input = JSON.parse(tool.inputPreview) as unknown;
    if (!input || typeof input !== "object" || Array.isArray(input)) return null;
    const record = input as Record<string, unknown>;
    if (Object.keys(record).length !== 2 || typeof record.id !== "string" || typeof record.expectedHash !== "string") return null;
    if (!RECIPE_ID_PATTERN.test(record.id) || !RECIPE_HASH_PATTERN.test(record.expectedHash)) return null;
    return { id: record.id, expectedHash: record.expectedHash };
  } catch {
    return null;
  }
}

export async function resolveToolShellCommand(
  tool: ExecutionToolRecord,
  resolveRecipeCommand?: ResolveRecipeCommand,
): Promise<TaskShellCommand | null> {
  if (tool.toolName === "shell_exec") return shellCommand(tool);
  if (tool.toolName !== "recipe_run") return null;
  const input = recipeRunInput(tool);
  if (input === null || resolveRecipeCommand === undefined) return null;
  try {
    const resolved = await resolveRecipeCommand(input);
    if (
      !resolved ||
      typeof resolved.command !== "string" ||
      !resolved.command ||
      typeof resolved.cwd !== "string" ||
      !resolved.cwd
    ) return null;
    return { command: resolved.command, cwd: resolved.cwd };
  } catch {
    return null;
  }
}
