import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { tryAcquireFlock } from "./flock.js";
import { TASK_FILE_MAX_BYTES, readLegacyTaskDocument, validateTaskDocument, type LegacyTaskRecord, type TaskRecordV4 } from "./task-store.js";
import { WORK_TASK_FILE_MAX_BYTES, mapLegacyWorkTasks, type WorkTask } from "./work-task-store.js";

export interface TaskUpgradeRow {
  id: string;
  kind: "arrangement" | "work";
  from: string;
  to: string;
  effectReviewRequired: boolean;
  acceptanceOpen: boolean;
}

export interface TaskUpgradePlan {
  blocked: boolean;
  reasons: string[];
  counts: { arrangements: number; workTasks: number; recurring: number; from: Record<string, number> };
  rows: TaskUpgradeRow[];
}

export interface TaskUpgradeReceipt {
  version: 1;
  dataDirectory: string;
  tasksBeforeSha256: string | null;
  workTasksBeforeSha256: string | null;
  tasksAfterSha256: string;
  legacyWorkTaskRenamed: boolean;
}

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function assertAuthorizedCopy(dataDirectory: string): string {
  const dir = resolve(dataDirectory);
  for (const block of [resolve(homedir(), ".serika"), resolve(homedir(), ".config", "serika")]) {
    if (dir === block || dir.startsWith(`${block}${sep}`)) throw new Error("拒绝操作日用 home；只允许已授权副本");
  }
  return dir;
}

const mapArrangement = (t: LegacyTaskRecord): TaskRecordV4 => ({
  ...t, kind: "arrangement",
  status: t.status === "scheduled" || t.status === "failed" || t.status === "interrupted" ? "pending" : t.status,
});

const legacyWorkStatus = (t: WorkTask): string =>
  t.status === "running" || t.status === "completed" || t.status === "cancelled" ? t.status
    : t.effectReviewRequired ? "needs_review" : t.acceptanceOpen ? "awaiting_acceptance"
    : t.runIds.length === 0 && t.delivery === null ? "ready" : "paused";

export function planTaskUpgrade(tasksValue: unknown | null, workTasksValue: unknown | null): { plan: TaskUpgradePlan; document?: ReturnType<typeof validateTaskDocument> } {
  const reasons: string[] = [];
  const from: Record<string, number> = {};
  const rows: TaskUpgradeRow[] = [];
  const bump = (key: string) => { from[key] = (from[key] ?? 0) + 1; };
  const legacyDoc = tasksValue === null ? { tasks: [], recurringTasks: [] } : readLegacyTaskDocument(tasksValue);
  const arrangements = legacyDoc.tasks.map(mapArrangement);
  const workTasks = workTasksValue === null ? [] : mapLegacyWorkTasks(workTasksValue);
  for (const t of legacyDoc.tasks) {
    bump(`arrangement:${t.status}`);
    rows.push({ id: t.id, kind: "arrangement", from: t.status, to: mapArrangement(t).status, effectReviewRequired: false, acceptanceOpen: false });
    if (t.status === "running") reasons.push(`未结算定时实例 ${t.id}`);
  }
  if (isRecord(workTasksValue) && Array.isArray(workTasksValue.tasks)) {
    for (const t of workTasksValue.tasks) if (isRecord(t) && typeof t.status === "string") bump(`work:${t.status}`);
  }
  for (const t of workTasks) {
    rows.push({ id: t.id, kind: "work", from: legacyWorkStatus(t), to: t.status, effectReviewRequired: t.effectReviewRequired, acceptanceOpen: t.acceptanceOpen });
    if (t.status === "running") reasons.push(`未结算工作任务 ${t.id}`);
  }
  const ids = [...arrangements, ...workTasks].map(t => t.id);
  if (new Set(ids).size !== ids.length) reasons.push("任务 ID 冲突");
  const ops = [...arrangements, ...workTasks, ...legacyDoc.recurringTasks].flatMap(t => t.creation ? [t.creation.operationId] : []);
  if (new Set(ops).size !== ops.length) reasons.push("创建键冲突");
  let document: ReturnType<typeof validateTaskDocument> | undefined;
  if (reasons.length === 0) {
    try {
      document = validateTaskDocument({ version: 5, tasks: [...workTasks, ...arrangements], recurringTasks: legacyDoc.recurringTasks });
      if (Buffer.byteLength(`${JSON.stringify(document)}\n`, "utf8") > TASK_FILE_MAX_BYTES) reasons.push("合并后的 tasks.json 超过 16 MiB，未截断");
    } catch (error) {
      reasons.push(error instanceof Error ? error.message : "合并结果无法通过 v5 校验");
    }
  }
  return {
    plan: { blocked: reasons.length > 0, reasons, counts: { arrangements: arrangements.length, workTasks: workTasks.length, recurring: legacyDoc.recurringTasks.length, from }, rows },
    ...(document && reasons.length === 0 ? { document } : {}),
  };
}

async function readOptional(path: string, max: number): Promise<{ bytes: Buffer; value: unknown } | null> {
  try {
    const stats = await lstat(path);
    if (!stats.isFile() || stats.isSymbolicLink() || stats.size > max) throw new Error(`${path} 非法或超限`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const bytes = await readFile(path);
  return { bytes, value: JSON.parse(bytes.toString("utf8")) as unknown };
}

async function writeNew(path: string, text: string): Promise<void> {
  const tmp = `${path}.${randomUUID()}.tmp`;
  const handle = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { await handle.writeFile(text, "utf8"); await handle.sync(); } finally { await handle.close(); }
  await rename(tmp, path);
  const dir = await open(dirname(path), "r");
  try { await dir.sync(); } finally { await dir.close(); }
}

export async function upgradeTaskCopy(input: { dataDirectory: string; dryRun?: boolean }): Promise<TaskUpgradePlan & { dryRun: boolean; receipt?: TaskUpgradeReceipt }> {
  const dir = assertAuthorizedCopy(input.dataDirectory);
  const tasksPath = join(dir, "tasks.json"), workPath = join(dir, "work-tasks.json");
  const tasks = await readOptional(tasksPath, TASK_FILE_MAX_BYTES), work = await readOptional(workPath, WORK_TASK_FILE_MAX_BYTES);
  if (tasks && isRecord(tasks.value) && tasks.value.version === 5) {
    if (work) throw new Error("tasks.json 已是 v5，同时仍有 work-tasks.json；未合并");
    const doc = validateTaskDocument(tasks.value);
    return { dryRun: input.dryRun === true, blocked: false, reasons: [], counts: {
      arrangements: doc.tasks.filter(t => t.kind === "arrangement").length,
      workTasks: doc.tasks.filter(t => t.kind === "work").length,
      recurring: doc.recurringTasks.length, from: {},
    }, rows: [] };
  }
  const planned = planTaskUpgrade(tasks?.value ?? null, work?.value ?? null);
  if (input.dryRun === true || planned.plan.blocked || !planned.document) return { ...planned.plan, dryRun: input.dryRun === true };
  const locks = [];
  for (const path of [tasksPath, workPath]) {
    const lock = await tryAcquireFlock(`${path}.lock`);
    if (!lock) throw new Error("任务文件正被写入；未升级");
    locks.push(lock);
  }
  try {
    const [againTasks, againWork] = await Promise.all([readOptional(tasksPath, TASK_FILE_MAX_BYTES), readOptional(workPath, WORK_TASK_FILE_MAX_BYTES)]);
    if (sha(againTasks?.bytes ?? Buffer.alloc(0)) !== sha(tasks?.bytes ?? Buffer.alloc(0)) || sha(againWork?.bytes ?? Buffer.alloc(0)) !== sha(work?.bytes ?? Buffer.alloc(0))) {
      throw new Error("升级期间源文件已变化；未写入");
    }
    const text = `${JSON.stringify(planned.document)}\n`;
    if (tasks) await writeFile(join(dir, "tasks.json.pre-v5"), tasks.bytes, { flag: "wx", mode: 0o600 });
    await writeNew(tasksPath, text);
    if (work) await rename(workPath, join(dir, "work-tasks.json.pre-v5"));
    const receipt: TaskUpgradeReceipt = {
      version: 1, dataDirectory: dir,
      tasksBeforeSha256: tasks ? sha(tasks.bytes) : null,
      workTasksBeforeSha256: work ? sha(work.bytes) : null,
      tasksAfterSha256: sha(Buffer.from(text)),
      legacyWorkTaskRenamed: true,
    };
    await writeFile(join(dir, "tasks-v5-upgrade.json"), `${JSON.stringify(receipt)}\n`, { mode: 0o600 });
    return { ...planned.plan, dryRun: false, receipt };
  } finally {
    for (const lock of locks.reverse()) await lock.release();
  }
}

export async function rollbackTaskCopy(input: { dataDirectory: string }): Promise<{ restored: true }> {
  const dir = assertAuthorizedCopy(input.dataDirectory);
  const receiptPath = join(dir, "tasks-v5-upgrade.json"), tasksPath = join(dir, "tasks.json");
  const receipt = JSON.parse(await readFile(receiptPath, "utf8")) as TaskUpgradeReceipt;
  if (sha(await readFile(tasksPath)) !== receipt.tasksAfterSha256) throw new Error("升级后已有新写入；停止回滚，不用备份覆盖副作用");
  if (receipt.tasksBeforeSha256 === null) await rm(tasksPath);
  else {
    const backup = join(dir, "tasks.json.pre-v5"), original = await readFile(backup);
    if (sha(original) !== receipt.tasksBeforeSha256) throw new Error("定时任务备份 SHA 不符；未回滚");
    await writeNew(tasksPath, original.toString("utf8"));
    await rm(backup);
  }
  if (receipt.workTasksBeforeSha256 !== null) {
    const backup = join(dir, "work-tasks.json.pre-v5"), original = await readFile(backup);
    if (sha(original) !== receipt.workTasksBeforeSha256) throw new Error("工作任务备份 SHA 不符；未回滚");
    await rename(backup, join(dir, "work-tasks.json"));
  }
  await rm(receiptPath);
  return { restored: true };
}
