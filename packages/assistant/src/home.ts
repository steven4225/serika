import type { WorkspaceCheckpointStore } from "./checkpoint-store.js";
import type { TaskStore, TaskSummaryV3 } from "./task-store.js";

export interface HomeOptions {
  modelAlias: string;
  modelId: string;
  workspaceRoot: string | null;
  directory: string;
  threadId: string;
  temporaryDirectory: boolean;
  temporaryThread: boolean;
  checkpointEnabled: boolean;
  taskEnabled: boolean;
  checkpointStore?: Pick<WorkspaceCheckpointStore, "getCurrent">;
  taskStore?: Pick<TaskStore, "list">;
  now?: Date;
  timeZone?: string;
}

export interface HomeItem {
  kind: "item" | "note";
  text: string;
  bullet: boolean;
  task?: HomeTask;
  taskList?: "inbox" | "pending";
}

export interface HomeTask {
  status: TaskSummaryV3["status"] | NonNullable<TaskSummaryV3["settlement"]>;
  id: string;
  prompt: string;
  runAt: string;
  detail: string | null;
}

export interface HomeSection {
  kind: "checkpoint" | "git" | "tasks";
  title: string;
  summary: string;
  items: HomeItem[];
}

export interface HomeSnapshot {
  version: 1;
  time: string;
  identity: {
    modelAlias: string;
    modelId: string;
    workspaceRoot: string | null;
    threadId: string;
    directory: string;
    temporaryDirectory: boolean;
    temporaryThread: boolean;
  };
  sections: HomeSection[];
  entries: string[];
}

const oneLine = (value: string) =>
  value.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").replace(/[\x00-\x1f\x7f-\x9f]/g, " ").replace(/\s+/g, " ").trim();
const errorText = (error: unknown) => error instanceof Error ? oneLine(error.message) : "读取失败";
const GIT_HINT_SUMMARY = "本页未重新核对 Git；输入 /resume 查看当前变化。checkpoint 的 pin 不是当前 HEAD。";
const item = (text: string): HomeItem => ({ kind: "item", text, bullet: false });
const bullet = (text: string): HomeItem => ({ kind: "item", text, bullet: true });
const note = (text: string): HomeItem => ({ kind: "note", text, bullet: false });
const listNote = (taskList: "inbox" | "pending", text: string): HomeItem => ({ ...note(text), taskList });
const section = (kind: HomeSection["kind"], title: string, summary: string, items: HomeItem[] = []): HomeSection => ({ kind, title, summary, items });

function taskItem(task: TaskSummaryV3): HomeItem {
  const detail = task.status === "completed" ? task.resultPreview : task.error === null ? null : `${task.error.code}: ${task.error.messagePreview}`;
  const fields: HomeTask = {
    status: task.settlement ?? task.status,
    id: oneLine(task.id),
    prompt: oneLine(task.promptPreview),
    runAt: oneLine(task.runAt),
    detail: detail ? oneLine(detail) : null,
  };
  return {
    ...bullet(`${fields.status} · ${fields.id} · ${fields.prompt} · runAt ${fields.runAt}${fields.detail !== null ? ` · ${fields.detail}` : ""}`),
    task: fields,
  };
}

async function checkpointSections(options: HomeOptions): Promise<HomeSection[]> {
  const progress = (summary: string, items: HomeItem[] = []) => section("checkpoint", "项目进度", summary, items);
  if (!options.checkpointEnabled) return [progress("checkpoint 未启用。")];
  if (!options.checkpointStore) return [progress("checkpoint store 不可用。")];
  try {
    const result = await options.checkpointStore.getCurrent();
    if (!result.ok) return [progress(`读取失败（${result.error.code}: ${oneLine(result.error.message)}）。`)];
    const current = result.current;
    if (!current) return [progress("尚无保存的 checkpoint。"), section("git", "Git", GIT_HINT_SUMMARY)];
    const sameThread = current.source.threadId === options.threadId;
    const items = [
      item(`目标：${oneLine(current.goal)}`),
      ...(current.currentPhase ? [item(`阶段：${oneLine(current.currentPhase)}`)] : []),
      item(`保存时间：${oneLine(current.updatedAt)}`),
      item(`来源 Thread：${oneLine(current.source.threadId)}${sameThread ? "（当前 Thread）" : "（与当前 Thread 不同；不是这段对话的续接）"}`),
      ...current.nextActions.slice(0, 3).map(action => item(`下一步：${oneLine(action)}`)),
      ...(current.nextActions.length > 3 ? [note(`另有 ${current.nextActions.length - 3} 条下一步未展示。`)] : []),
    ];
    return [
      progress(`${current.status === "completed" ? "上次完成的 checkpoint" : `checkpoint ${current.status}`} · v${current.version}`, items),
      section("git", "Git", GIT_HINT_SUMMARY),
    ];
  } catch (error) {
    return [progress(`读取失败（${errorText(error)}）。`)];
  }
}

async function taskSection(options: HomeOptions): Promise<HomeSection> {
  if (!options.taskEnabled) return section("tasks", "本地任务", "task 未启用。");
  if (!options.taskStore) return section("tasks", "本地任务", "task store 不可用。");
  const items: HomeItem[] = [];
  const appendList = (list: "inbox" | "pending", label: string, result: Awaited<ReturnType<TaskStore["list"]>>) => {
    if (!result.ok) {
      items.push(listNote(list, `${label}：读取失败（${result.error.code}: ${oneLine(result.error.message)}）。`));
    } else {
      items.push(listNote(list, `${label}${result.value.truncated ? "（仅展示前 5 条，另有未展示）" : ""}：`));
      items.push(...(result.value.tasks.length ? result.value.tasks.map(taskItem) : [bullet("无")]));
    }
  };
  try { appendList("inbox", "未确认终态记录", await options.taskStore.list({ inbox: true, limit: 5 })); }
  catch (error) { items.push(listNote("inbox", `未确认终态记录：读取失败（${errorText(error)}）。`)); }
  try {
    const [waiting, running] = await Promise.all([
      options.taskStore.list({ status: "pending", limit: 5 }),
      options.taskStore.list({ status: "running", limit: 5 }),
    ]);
    const recent = !waiting.ok ? waiting : !running.ok ? running
      : { ok: true as const, value: { tasks: [...running.value.tasks, ...waiting.value.tasks], truncated: waiting.value.truncated || running.value.truncated } };
    appendList("pending", "最近创建的 pending/running", recent);
  } catch (error) { items.push(listNote("pending", `最近创建的 pending/running：读取失败（${errorText(error)}）。`)); }
  items.push(note("completed 只表示 worker Run 正常结束，不代表业务成功或桌面通知已送达。"));
  return section("tasks", "本地任务", "", items);
}

export async function readHomeSnapshot(options: HomeOptions): Promise<HomeSnapshot> {
  const now = options.now ?? new Date();
  const timeZone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const date = new Intl.DateTimeFormat("zh-CN", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false,
  }).format(now);
  return {
    version: 1,
    time: `${date}（${timeZone}）`,
    identity: {
      modelAlias: oneLine(options.modelAlias),
      modelId: oneLine(options.modelId),
      workspaceRoot: options.workspaceRoot ? oneLine(options.workspaceRoot) : null,
      threadId: oneLine(options.threadId),
      directory: oneLine(options.directory),
      temporaryDirectory: options.temporaryDirectory,
      temporaryThread: options.temporaryThread,
    },
    sections: [...(await checkpointSections(options)), await taskSection(options)],
    entries: ["/modules", ...(options.checkpointEnabled ? ["/resume"] : []), ...(options.taskEnabled ? ["/task inbox"] : [])],
  };
}

export function formatHome(snapshot: HomeSnapshot): string {
  const { identity } = snapshot;
  const lines = [
    "Serika Home",
    `时间：${snapshot.time}`,
    `模型：${identity.modelAlias}（${identity.modelId}；配置值，不代表本次已联网验证）`,
    `Workspace：${identity.workspaceRoot ?? "未设置"}`,
    `Thread：${identity.threadId}`,
    `Transcript 目录：${identity.directory}`,
    ...(identity.temporaryDirectory ? ["注意：transcript 目录为本次临时生成；重启不会自动回到这里。"] : []),
    ...(identity.temporaryThread ? ["注意：Thread ID 为本次临时生成；重启不会自动回到这段对话。"] : []),
  ];
  for (const current of snapshot.sections) {
    if (current.kind !== "git") lines.push("");
    lines.push(`${current.title}：${current.summary}`);
    lines.push(...current.items.map(entry => `  ${entry.bullet ? "- " : ""}${entry.text}`));
  }
  lines.push("", "可用入口：", ...snapshot.entries.map(entry => `  ${entry}`));
  return lines.join("\n");
}

export async function renderHome(options: HomeOptions): Promise<string> {
  return formatHome(await readHomeSnapshot(options));
}
