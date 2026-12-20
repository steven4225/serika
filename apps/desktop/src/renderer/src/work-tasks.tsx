import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AutomationScheduleAction, TaskArrangement, TaskListV3, TaskNotification, TaskRecordV4 } from "@serika/assistant";
import { arrangementDisplayStatus, taskNotificationCopy } from "@serika/assistant/browser";
import { formatRecordTime } from "../../shared/execution-records.js";
import {
  createSavedTaskNoticeReader, createTaskNoticeDismissals, draftScope, emptyTaskDrafts,
  humanFacingTitle, preparationLabel,
  type AppInfo, type ConversationDraftScope, type ExecutionRunRecord, type RunResponse,
  type TaskCreationDraft, type TaskDrafts, type TaskDraftUpdate,
} from "../../shared/ui-contract.js";
import {
  workTaskPhase, type WorkTask, type WorkTaskArtifactPreview, type WorkTaskContinuation,
  type WorkTaskDeliveryDraft, type WorkTaskInputs, type WorkTaskObservedOutcome,
  type WorkTaskPhase, type WorkTaskResult,
} from "../../shared/work-tasks.js";
import type { ContextDiagnostics } from "@serika/assistant";
import { submitCreation } from "./creation-operation.js";
import { Icon } from "./icons.js";
import { MessageContent } from "./markdown.js";
import { inboxPrimaryLine, localWhen, reminderClock, reminderRows, scheduleStatusLabel, type ReminderDisplayRow } from "./reminder-copy.js";

export function automationArrangementLabel(arrangement?: TaskArrangement): string {
  if (arrangement?.kind === "skill") return `Skill ${humanFacingTitle(arrangement.skillId, "文本技能")}`;
  if (arrangement?.kind === "reminder") return "提醒";
  if (arrangement?.kind === "todoist-brief") return "Todoist 日报";
  if (arrangement?.kind === "rss-digest") return "RSS 资讯";
  return "定时任务";
}

export function NotificationSettingsButton() {
  const [notice, setNotice] = useState("");
  return <span className="notification-settings-entry">
    <button type="button" className="btn-secondary" onClick={() => {
      void Promise.resolve(window.runloom.openNotificationSettings?.())
        .then((result) => setNotice(result?.message ?? "请手动进入系统设置 → 通知 → Serika 通知。"))
        .catch(() => setNotice("未能打开系统设置。请手动进入系统设置 → 通知 → Serika 通知。"));
    }}>打开系统通知设置</button>
    {notice ? <span role="status">{notice}</span> : null}
  </span>;
}

export const taskStatusLabels: Record<WorkTaskPhase, string> = {
  ready: "待开始", running: "正在执行", paused: "本轮结束 · 未验收", needs_review: "效果待核对",
  awaiting_acceptance: "交付待验收", completed: "验收通过", cancelled: "任务已取消",
};

export const criterionStatusLabels = { passed: "通过", failed: "未通过", blocked: "被阻断", not_run: "尚未验收" };

export function selectCurrentTask(tasks: readonly WorkTask[]): WorkTask | null {
  return tasks.find((task) => workTaskPhase(task) === "needs_review")
    ?? tasks.find((task) => task.status === "running")
    ?? tasks.find((task) => workTaskPhase(task) === "awaiting_acceptance")
    ?? tasks.find((task) => !["completed", "cancelled"].includes(task.status))
    ?? tasks[0] ?? null;
}

export function restoredTaskId(tasks: readonly WorkTask[], savedId: string | null): string | null {
  const urgent = tasks.find((task) => workTaskPhase(task) === "needs_review") ?? tasks.find((task) => task.status === "running");
  if (urgent) return urgent.id;
  const saved = tasks.find((task) => task.id === savedId);
  if (saved && ["completed", "cancelled"].includes(saved.status)) {
    return tasks.find((task) => !["completed", "cancelled"].includes(task.status))?.id ?? saved.id;
  }
  return savedId ?? selectCurrentTask(tasks)?.id ?? null;
}

export function taskActions(task: WorkTask) {
  const phase = workTaskPhase(task);
  return {
    run: phase === "ready" || phase === "paused",
    delivery: phase === "paused" || phase === "awaiting_acceptance",
    accept: phase === "awaiting_acceptance" && task.delivery !== null,
    rework: phase === "awaiting_acceptance",
    reconcile: phase === "needs_review",
    cancel: phase === "ready" || phase === "paused" || phase === "awaiting_acceptance",
  };
}

export function unreconciledRuns(runs: readonly ExecutionRunRecord[], tasks: readonly WorkTask[]): ExecutionRunRecord[] {
  return runs.filter((run) => run.tools.some((tool) => tool.status === "unknown") && !tasks.some((task) =>
    task.id === run.workTaskId && task.threadId === run.threadId && task.runIds.includes(run.runId)
      && task.reconciliations.some((report) => report.runId === run.runId),
  ));
}

export function isTaskRun(task: WorkTask, run: ExecutionRunRecord): boolean {
  return run.workTaskId === task.id && run.threadId === task.threadId && run.phase === "primary" && task.runIds.includes(run.runId);
}

export const lines = (text: string): string[] => text.split("\n").map((line) => line.trim()).filter(Boolean);

export function taskFormAcceptance(artifacts: string, human: string, commands: string, cwd: string): WorkTaskInputs["createWorkTask"]["acceptance"] {
  return [
    ...lines(artifacts).map((path, index) => ({ id: `artifact-${index + 1}`, description: `写入并读回核对：${path}`, required: true, method: "automatic" as const, verification: { kind: "artifact_exists" as const, path, requireReadback: true } })),
    ...lines(commands).map((command, index) => ({ id: `test-${index + 1}`, description: `修改后测试成功：${command}`, required: true, method: "automatic" as const, verification: { kind: "shell_exit_zero" as const, command, cwd: cwd.trim() || "." } })),
    ...lines(human).map((description, index) => ({ id: `human-${index + 1}`, description, required: true, method: "human" as const, verification: { kind: "human" as const } })),
  ];
}

export type TaskTemplateId = "document" | "edit" | "maintain";
export interface TaskFormDraft { goal: string; constraints: string; artifacts: string; human: string }
export const TASK_TEMPLATES: Record<TaskTemplateId, { label: string; draft: TaskFormDraft }> = {
  maintain: {
    label: "持续推进项目计划",
    draft: {
      goal: "持续维护 work-plan.md：依据我指定的项目材料形成带来源的结论、优先事项和可执行下一步，后续在同一任务里继续修改与交付。首次执行先向我确认材料与当前要求。",
      constraints: "每轮先读当前材料与 work-plan.md；缺文件时只可按确认要求新建，不凭历史摘要推断磁盘\n只写入或编辑 work-plan.md，保留未要求修改的章节；标明材料来源与未核验事实\n修改后读回核对；每个下一步写明动作、预期产物和完成条件",
      artifacts: "work-plan.md",
      human: "关键结论可追溯到当前材料，未核验事实单独说明\n旧章节与未要求修改的内容保留\n下一步有动作、产物和完成条件，能直接执行",
    },
  },
  document: {
    label: "整理材料成文档",
    draft: {
      goal: "读取我指定的材料，整理成一份带来源、优先事项和具体下一步的文档，保存到 work-plan.md。请先确认材料路径，不要编造来源。",
      constraints: "先读取当前磁盘中的指定材料，不以旧对话或摘要代替；缺失或矛盾之处直说\n只新建指定产物，不修改其他文件\n保存后读回核对；已有文件不要覆盖",
      artifacts: "work-plan.md",
      human: "关键结论能追溯到材料，步骤可以直接执行",
    },
  },
  edit: {
    label: "修改已有文档",
    draft: {
      goal: "读取 work-plan.md，按我的要求修改，并保留无关章节。请先向我确认具体修改要求。",
      constraints: "先读当前文件，不凭旧对话或摘要改写\n只编辑 work-plan.md，保留未要求修改的内容\n修改后读回核对；缺文件或匹配不唯一时停止",
      artifacts: "work-plan.md",
      human: "修改符合本次要求，原有无关内容保留",
    },
  },
};

export function taskNextAction(task: WorkTask): string {
  switch (workTaskPhase(task)) {
    case "ready": return "开始执行";
    case "running": return "查看本轮进度";
    case "paused": return "检查产物并交付，或继续一轮";
    case "needs_review": return "先核对未知效果";
    case "awaiting_acceptance": return "查看验收结果";
    case "completed": return "查看已验收产物";
    case "cancelled": return "查看任务记录";
  }
}

export function taskVerificationSummary(task: WorkTask): string | null {
  if (workTaskPhase(task) !== "awaiting_acceptance" && task.status !== "completed") return null;
  const required = task.acceptance.filter((item) => item.required);
  const automatic = required.filter((item) => item.method === "automatic");
  const failed = automatic.filter((item) => item.status === "failed" || item.status === "blocked");
  if (failed.length) return `程序检查 ${failed.length} 项未通过 · 查看原因`;
  const pending = automatic.filter((item) => item.status !== "passed");
  if (pending.length) return `程序检查 ${pending.length} 项待核验`;
  const human = required.filter((item) => item.method === "human");
  if (human.some((item) => item.status === "failed")) return "人工审核未通过 · 可退回修改";
  if (human.some((item) => item.status !== "passed")) return `${automatic.length ? "程序检查通过 · " : ""}等待你审核`;
  return task.status === "completed" ? "必需验收全部通过" : "查看交付与验收结果";
}

export function taskSelectionKey(info: Pick<AppInfo, "configPath" | "workspaceRoot" | "threadId" | "directory"> | null): string | null {
  return info ? `runloom-current-task:${JSON.stringify([info.configPath ?? null, info.workspaceRoot, info.threadId, info.directory])}` : null;
}

export function readTaskSelection(storage: Pick<Storage, "getItem">, key: string): string | null {
  try {
    const id = storage.getItem(key);
    return id && id.length <= 1024 ? id : null;
  } catch {
    return null;
  }
}

export function saveTaskSelection(storage: Pick<Storage, "setItem" | "removeItem">, key: string, id: string | null): void {
  try {
    if (id === null) storage.removeItem(key);
    else storage.setItem(key, id);
  } catch { /* A preference cannot prevent working. */ }
}

const CONTINUATION_TOOL_STATUS = { requested: "等待确认", not_started: "未执行", started: "执行中", completed: "调用结束", failed: "调用失败", unknown: "效果未知" };
const CONTINUATION_RUN_STATUS = { running: "正在执行", completed: "本轮正常结束", failed: "失败", cancelled: "已取消", timed_out: "超时", max_steps: "达到步数上限", interrupted: "已中断" };

export function taskRecoveryGuidance(task: WorkTask, data: WorkTaskContinuation): string | null {
  if (workTaskPhase(task) === "needs_review" || data.requiresReview) return "先核对实际效果：打开下方最新回执，对照文件或目标应用；说明哪些已生效、哪些未生效。仍不确定就保持暂停，不要重做。核对后还需另行开始下一轮。";
  if (data.receiptUnavailable) return "最新执行记录不可用。先检查当前文件或目标应用，不要根据上次回复认定成功，也不要直接重复操作。";
  if (workTaskPhase(task) !== "paused" || !data.latestRun) return null;
  const run = data.latestRun;
  if (run.status === "interrupted") return "上次执行被中断，已恢复任务记录，但没有自动续跑。已记录的效果不重做；补充本轮要求后，点击下方“开始下一轮”，助手会先读取当前文件。";
  if (run.status === "timed_out") return "模型时间已用完，不是在等你确认。查看已完成部分，把剩余工作写入补充指令，再开始下一轮；不会自动增加预算。";
  if (run.completion?.reason === "budget_exhausted") return "本轮用完时间或步骤预算，还未完成验收。查看已完成部分，把剩余工作写入补充指令，再开始下一轮；不会自动增加预算。";
  if (run.status === "cancelled") return "本轮已停止，但停止不会撤回已发生的修改。先看回执和产物，需要继续时再开始下一轮。";
  if (run.status === "failed") return "本轮执行失败。先打开最新回执查看具体错误，修正缺失配置、材料或执行条件后再继续；不会自动重放。";
  switch (run.completion?.reason) {
    case "needs_confirmation": return "本轮有操作未获允许。先看最新回执，决定调整要求还是重新发起；下一轮工具仍会重新请求确认。";
    case "needs_information": return "现有材料、工具或验收条件不足。请补充缺失信息；若多条测试无法合并，需使用同一目录下的一条明确测试命令。只有人工标准的任务可先提交交付，再由你审核。";
    case "needs_review": return "结束检查发现执行记录需要核对。请先查看最新回执与实际效果，不要直接重复执行。";
    case "delivered": return "本轮结束检查通过，但任务尚未确认交付。查看产物并提交交付，重新核验程序项；不能把这条结束原因当作最终验收。";
    default: return "本轮已结束，任务尚未验收。已有产物可提交交付；还有工作则填写补充指令并开始下一轮。";
  }
}

export function ContinuationSummary({ task, data, diagnostics, onRun }: {
  task: WorkTask; data: WorkTaskContinuation; diagnostics: ContextDiagnostics | null; onRun: (id: string) => void;
}) {
  const source = diagnostics?.lastPreparationSource;
  const preparation = source?.workTaskId === task.id && source.runId === task.runIds.at(-1) ? diagnostics?.lastPreparation : null;
  const guidance = taskRecoveryGuidance(task, data);
  return <section className="task-continuation" aria-label="从这里继续">
    <h3>从这里继续</h3>
    {guidance ? <p className="work-task-notice" role="status">{guidance}</p> : null}
    {data.requiresReview ? <p className="work-task-warning">有一笔效果还没核对，不会自动重做。请先阅读回执并报告实际观察。</p> : null}
    {data.receiptUnavailable ? <p className="work-task-notice">最新回执缺失或归属不符，没有用旧 Run 代替。下一轮须重新核对当前文件。</p> : null}
    {data.latestRun ? <>
      <p>{CONTINUATION_RUN_STATUS[data.latestRun.status]} <button className="ghost" onClick={() => onRun(data.latestRun!.runId)}>查看最新回执</button></p>
      {data.latestRun.conclusion ? <details><summary>上轮助手结论{data.latestRun.conclusionTruncated ? "（截断）" : ""} · 尚非验收</summary><pre>{data.latestRun.conclusion}</pre></details> : null}
      {data.latestRun.tools.length ? <ul className="continuation-receipts">{data.latestRun.tools.map((tool) => <li key={tool.toolCallId}><code>{tool.toolName}</code><span>{CONTINUATION_TOOL_STATUS[tool.status]}</span>{tool.path ? <small>{tool.path}</small> : null}</li>)}</ul> : null}
      <p className="hint">{data.latestRun.toolsTruncated ? "这里只列最后 8 次调用，完整结果见回执。调用结束不等于业务成功。" : "调用结束不等于业务成功，详细结果见回执。"}</p>
    </> : !data.receiptUnavailable ? <p className="hint">还没有执行记录。首次启动不会恢复工具授权。</p> : null}
    {data.previousDelivery ? <>
      <details><summary>上次提交的交付 · 历史参考</summary><pre>{data.previousDelivery.summary}</pre>{data.previousDelivery.truncated ? <p className="hint">预览已截断，完整内容见下方交付。</p> : null}</details>
      {data.previousDelivery.unresolved.length ? <div className="work-task-warning"><strong>未解决事项</strong><ul>{data.previousDelivery.unresolved.map((item, index) => <li key={index}>{item}</li>)}</ul></div> : null}
    </> : null}
    <details><summary>这轮是否用过压缩摘要</summary>
      {preparation ? <><p>{preparationLabel(preparation.outcome)}</p><p className="hint">Run {source!.runId} · 记录 {preparation.compactionId ?? "无"}</p>{preparation.error ? <p className="error">{preparation.error.code}: {preparation.error.message}</p> : null}</>
        : <p className="hint">本进程没有与此任务最新 Run 对得上的准备结果；重启不恢复使用证明。</p>}
      {diagnostics?.latestValidCompaction ? <p className="hint">当前 Thread 的历史有效记录：{diagnostics.latestValidCompaction.id}。不等于这轮已经使用。</p> : null}
    </details>
    <p className="hint">继续会开新 Run，先读当前文件再修改。交付和摘要不是磁盘事实；关窗不保证继续执行。</p>
  </section>;
}

export function TaskContinuation({ task, onRun }: { task: WorkTask; onRun: (id: string) => void }) {
  const [data, setData] = useState<WorkTaskContinuation | null>(null);
  const [diagnostics, setDiagnostics] = useState<ContextDiagnostics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [contextError, setContextError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    setData(null);
    setDiagnostics(null);
    setError(null);
    setContextError(null);
    void window.runloom.getWorkTaskContinuation({ id: task.id, expectedRevision: task.revision }).then((result) => {
      if (!active) return;
      if (result.ok) setData(result.value);
      else setError(`${result.error.code}: ${result.error.message}`);
    }).catch(() => {
      if (active) setError("续做信息读取失败，请重新读取任务；不会自动执行。");
    });
    void window.runloom.getContextDiagnostics().then((result) => {
      if (!active) return;
      if (result.ok) setDiagnostics(result.value);
      else setContextError(`${result.error.code}: ${result.error.message}`);
    }).catch(() => {
      if (active) setContextError("压缩诊断读取失败，不能据此判断摘要已使用。");
    });
    return () => { active = false; };
  }, [task.id, task.revision]);
  return <>
    {data ? <ContinuationSummary task={task} data={data} diagnostics={diagnostics} onRun={onRun} /> : <p className={error ? "error" : "hint"} role="status">{error ?? "正在读取续做信息…"}</p>}
    {contextError ? <p className="error" role="status">压缩诊断不可用：{contextError}</p> : null}
  </>;
}

export const emptyTaskCreation = (): TaskCreationDraft => ({ goal: "", constraints: "", artifacts: "", human: "", commands: "", testCwd: ".", template: null });

export function useWorkTasks(enabled: boolean, busy: boolean, refreshToken: number, onRunStarted: (text: string) => void, selectionKey: string | null = null, scope: ConversationDraftScope | null = null) {
  const [tasks, setTasks] = useState<WorkTask[]>([]);
  const [task, setTask] = useState<WorkTask | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [acting, setActing] = useState(false);
  const [savedDrafts, setSavedDrafts] = useState<TaskDrafts>(emptyTaskDrafts);
  const [draftReady, setDraftReady] = useState(false);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [draftSaving, setDraftSaving] = useState(false);
  const draftWrite = useRef<Promise<void>>(Promise.resolve());
  const draftState = useRef<TaskDrafts>(emptyTaskDrafts());
  const draftSequence = useRef(0);
  const draftIdentity = useRef<string | null>(null);
  const unsavedUpdates = useRef(new Map<string, TaskDraftUpdate>());
  const scopeIdentity = scope ? JSON.stringify(draftScope(scope)) : null;
  const request = useRef(0);
  const selected = useRef<string | null>(null);
  const restoring = useRef(true);
  const inFlight = useRef(false);
  const [refresh, setRefresh] = useState(0);

  useEffect(() => {
    restoring.current = true;
    selected.current = selectionKey ? readTaskSelection(window.localStorage, selectionKey) : null;
    setTask(null);
    setTasks([]);
    setError(null);
    setNotice(null);
  }, [selectionKey]);

  useEffect(() => {
    let active = true;
    setDraftReady(false);
    setDraftError(null);
    setDraftSaving(false);
    draftWrite.current = Promise.resolve();
    draftIdentity.current = null;
    draftState.current = emptyTaskDrafts();
    setSavedDrafts(emptyTaskDrafts());
    unsavedUpdates.current.clear();
    if (!scope) return;
    void window.runloom.loadConversationDraft(scope).then((saved) => {
      if (!active) return;
      const loaded = saved.taskDrafts ?? emptyTaskDrafts();
      if (saved.uncertainSteer?.taskId) {
        const pending = saved.uncertainSteer;
        if (!loaded.instructions[pending.taskId!]) loaded.instructions[pending.taskId!] = pending.text;
        loaded.composerTaskId = pending.taskId!;
      }
      draftIdentity.current = scopeIdentity;
      draftState.current = loaded;
      setSavedDrafts(loaded);
      setDraftReady(true);
      if (loaded.composerTaskId) {
        selected.current = loaded.composerTaskId;
        restoring.current = false;
        setRefresh((value) => value + 1);
      }
    }).catch(() => {
      if (active) setDraftError("任务草稿无法读取；原文件未覆盖，创建和续做已停用。修复后重新加载。");
    });
    return () => {
      active = false;
      ++draftSequence.current;
    };
  }, [scopeIdentity]);

  const saveDraft = (update: TaskDraftUpdate) => {
    if (!scope || !draftReady || draftIdentity.current !== scopeIdentity) return;
    const next = structuredClone(draftState.current);
    if (update.kind === "created" || update.kind === "composer") next.composerTaskId = update.taskId;
    else if (update.kind === "creation") next.creation = update.value;
    else if (update.text) next.instructions[update.taskId] = update.text;
    else delete next.instructions[update.taskId];
    draftState.current = next;
    setSavedDrafts(next);
    setDraftSaving(true);
    const updateKey = update.kind === "instruction" ? `instruction:${update.taskId}` : update.kind;
    unsavedUpdates.current.set(updateKey, update);
    const sequence = ++draftSequence.current;
    const write = draftWrite.current.then(() => window.runloom.saveTaskDraft(scope, update));
    draftWrite.current = write;
    void write.then(() => {
      if (unsavedUpdates.current.get(updateKey) === update) unsavedUpdates.current.delete(updateKey);
      if (sequence !== draftSequence.current) return;
      setDraftError(null);
      setDraftSaving(false);
    }).catch(() => {
      if (sequence !== draftSequence.current) return;
      setDraftError("任务草稿未保存；内容仍保留，恢复保存位置后点击重试。");
      setDraftSaving(false);
    });
  };

  const flushDrafts = async () => {
    await draftWrite.current;
    if (!draftReady || draftError || draftIdentity.current !== scopeIdentity) throw new Error("任务草稿未保存");
  };
  const remember = useCallback((id: string | null) => {
    selected.current = id;
    if (selectionKey) saveTaskSelection(window.localStorage, selectionKey, id);
  }, [selectionKey]);
  const reread = useCallback(() => setRefresh((value) => value + 1), []);

  useEffect(() => {
    if (!enabled) return;
    const current = ++request.current;
    setLoading(true);
    void (async () => {
      try {
        const list = await window.runloom.listWorkTasks();
        if (current !== request.current) return;
        if (!list.ok) {
          setError(`${list.error.code}: ${list.error.message}`);
          return;
        }
        setTasks(list.value);
        const id = restoring.current ? restoredTaskId(list.value, selected.current) : selected.current ?? selectCurrentTask(list.value)?.id ?? null;
        if (id === null) {
          setTask(null);
          setError(null);
          return;
        }
        const detail = await window.runloom.getWorkTask(id);
        if (current !== request.current) return;
        if (!detail.ok) {
          if (detail.error.code === "WORK_TASK_NOT_FOUND" && selected.current !== null) {
            remember(null);
            setTask(null);
            setNotice("上次选中的任务不可用，已取消该选择；不会自动执行其他任务。");
            reread();
            return;
          }
          setError(`${detail.error.code}: ${detail.error.message}`);
          return;
        }
        remember(detail.value.id);
        restoring.current = false;
        setTask(detail.value);
        setError(null);
      } catch {
        if (current === request.current) setError("任务读取失败；旧内容不能用于操作，请重新读取。");
      } finally {
        if (current === request.current) setLoading(false);
      }
    })();
    return () => { request.current += 1; };
  }, [enabled, refreshToken, refresh, remember]);

  const select = (id: string) => {
    if (inFlight.current || id === selected.current) return;
    ++request.current;
    remember(id);
    setTask(null);
    setNotice(null);
    reread();
  };
  const hydrated = draftReady && draftIdentity.current === scopeIdentity;
  const locked = !enabled || busy || acting || loading || error !== null || !hydrated || draftError !== null;

  async function change(action: () => Promise<WorkTaskResult<WorkTask> | RunResponse>, success: string, runText?: string): Promise<boolean> {
    if (locked || inFlight.current) return false;
    inFlight.current = true;
    ++request.current;
    setActing(true);
    setNotice(null);
    let ok = false;
    try {
      await flushDrafts();
      const result = await action();
      ok = result.ok;
      if (result.ok) {
        if ("value" in result) {
          remember(result.value.id);
          setTask(result.value);
        }
        if (runText !== undefined) onRunStarted(runText);
        setNotice(success);
      } else if ("error" in result) {
        setNotice(result.error.code === "WORK_TASK_REVISION_CONFLICT" ? "任务已变化，本次未重试。重新读取后请核对新内容，再操作。" : `${result.error.code}: ${result.error.message}`);
      } else {
        setNotice("本轮未启动（状态或版本已变化，或当前忙）。重新读取后再决定，不会自动重发。");
      }
    } catch {
      setNotice("操作结果未收到，可能已生效。只重新读取，不自动重发；请核对当前任务。");
    } finally {
      inFlight.current = false;
      setActing(false);
      setLoading(true);
      reread();
    }
    return ok;
  }

  return {
    tasks, task, enabled, loading, error, notice, locked, acting, select, reread,
    draftReady: hydrated, draftError, draftSaving, flushDrafts, creationDraft: hydrated ? savedDrafts.creation : null,
    setCreationDraft: (value: TaskCreationDraft | null) => saveDraft({ kind: "creation", value }),
    composerTaskId: hydrated ? savedDrafts.composerTaskId : null,
    setComposerTaskId: (taskId: string | null) => saveDraft({ kind: "composer", taskId }),
    instruction: task ? savedDrafts.instructions[task.id] ?? "" : "",
    setInstruction: (text: string) => { if (task) saveDraft({ kind: "instruction", taskId: task.id, text }); },
    clearInstruction: (taskId: string, expectedText: string) => {
      if (draftState.current.instructions[taskId]?.trim() === expectedText.trim()) saveDraft({ kind: "instruction", taskId, text: "", expectedText });
    },
    reloadDrafts: () => { window.location.reload(); },
    retryDrafts: () => {
      if (!draftReady) {
        window.location.reload();
        return;
      }
      const updates = [...unsavedUpdates.current.values()];
      draftWrite.current = Promise.resolve();
      for (const update of updates) saveDraft(update);
    },
    create: (input: WorkTaskInputs["createWorkTask"]) => change(
      () => submitCreation(window.localStorage, `${scopeIdentity}:work`, input, (operationId) => window.runloom.createWorkTask({ ...input, operationId })),
      "任务已创建；尚未执行。",
    ),
    run: async (instruction: string) => {
      if (!task) return false;
      const id = task.id;
      const started = await change(
        () => window.runloom.runWorkTask({ id, expectedRevision: task.revision, ...(instruction.trim() ? { instruction: instruction.trim() } : {}) }),
        "本轮已启动；程序检查通过后提交交付，人工项仍须你审核。",
        instruction.trim() || task.goal,
      );
      if (started && draftState.current.instructions[id]?.trim() === instruction.trim()) {
        saveDraft({ kind: "instruction", taskId: id, text: "", expectedText: instruction });
      }
      return started;
    },
    deliver: (summary: string, artifacts: string[], unresolved: string[]) => task
      ? change(() => window.runloom.submitWorkTaskDelivery({ id: task.id, expectedRevision: task.revision, summary, artifactRefs: artifacts, unresolved }), "交付已提交。自动项由后端核验，人工项等待你判断。")
      : Promise.resolve(false),
    accept: (criterionId: string, decision: "passed" | "failed", note: string) => task
      ? change(() => window.runloom.recordHumanAcceptance({ id: task.id, expectedRevision: task.revision, criterionId, decision, ...(note.trim() ? { note: note.trim() } : {}) }), "人工验收已记录；任务是否完成以全部必需项为准。")
      : Promise.resolve(false),
    reconcile: (observedOutcome: WorkTaskObservedOutcome, decision: "continue" | "cancel", note: string) => task
      ? change(() => window.runloom.reconcileWorkTask({ id: task.id, expectedRevision: task.revision, observedOutcome, decision, note }), decision === "continue" ? "核对已记录，任务回到暂停。须另外点击开始下一轮；工具仍需重新确认。" : "核对已记录，任务已取消。已发生的效果不会撤回。")
      : Promise.resolve(false),
    cancel: () => task ? change(() => window.runloom.cancelWorkTask({ id: task.id, expectedRevision: task.revision }), "任务已取消；已发生的效果不会撤回。") : Promise.resolve(false),
    rework: () => task ? change(() => window.runloom.requestWorkTaskChanges({ id: task.id, expectedRevision: task.revision }), "已退回修改，验收已清空；下一轮需要单独启动。") : Promise.resolve(false),
  };
}

export type WorkTaskView = ReturnType<typeof useWorkTasks>;

export function CurrentTask({ view, onOpen, onCompose, compact = false }: { view: WorkTaskView; onOpen: () => void; onCompose?: () => void; compact?: boolean }) {
  if (!view.enabled || (!view.task && !view.error && !view.loading)) return null;
  if (!view.task && view.loading && !view.error) {
    return <section className="current-work-task" aria-label="当前工作任务" role="status"><span>正在恢复本对话的任务…</span><small>只读取保存状态，不会自动执行。</small></section>;
  }
  const task = view.task;
  const canRun = task && taskActions(task).run && !view.error;
  const phase = task ? workTaskPhase(task) : null;
  const action = !task || view.error ? "查看原因" : phase === "needs_review" ? "核对效果" : phase === "awaiting_acceptance" ? "查看产物并审核" : task.status === "completed" ? "查看已验收产物" : "查看任务";
  return <section className={`current-work-task ${compact ? "compact " : ""}${task ? `task-${task.status}` : ""}`} aria-label="当前工作任务">
    <div className="current-task-heading">
      <Icon name="activity" size={16} />
      <div className="current-task-copy">
        <strong title={task?.goal}>{view.error ? "工作任务暂不可用" : task?.goal}</strong>
        <small>{view.error ? view.error : view.loading ? "正在刷新" : taskStatusLabels[workTaskPhase(task!)]}</small>
      </div>
      {compact ? <button className="ghost" onClick={onOpen}>{action}</button> : null}
    </div>
    {!compact && task && !view.error ? <p className="current-task-action">{taskVerificationSummary(task) ?? taskNextAction(task)}</p> : null}
    {!compact && phase === "needs_review" ? <p className="hint">上次执行的效果还不确定。先核对，不会自动重做。</p> : null}
    {!compact && task?.delivery && (phase === "awaiting_acceptance" || task.status === "completed") ? <div className="current-task-artifacts">{task.delivery.artifactRefs.map((path) => <button className="ghost" key={path} onClick={onOpen}>{path}</button>)}{task.delivery.unresolved.length ? <p className="work-task-warning">仍有未解决事项，请查看交付详情。</p> : null}</div> : null}
    {!compact ? <div className="work-task-buttons">{canRun && onCompose ? <button className="btn-primary" disabled={view.locked} onClick={onCompose}>{phase === "ready" ? "准备开始任务" : "补充要求并继续"}</button> : null}<button className={canRun ? "btn-secondary" : "btn-primary"} onClick={onOpen}>{action}</button></div> : null}
    {!compact && view.notice ? <p className="hint" role="status">{view.notice}</p> : null}
  </section>;
}

function CreateTask({ view, onClose, initialGoal = "" }: { view: WorkTaskView; onClose: () => void; initialGoal?: string }) {
  const { goal, constraints, artifacts, human, commands, testCwd, template } = view.creationDraft ?? { ...emptyTaskCreation(), goal: initialGoal };
  const update = (patch: Partial<TaskCreationDraft>) => view.setCreationDraft({ ...(view.creationDraft ?? { ...emptyTaskCreation(), goal: initialGoal }), ...patch });
  useEffect(() => {
    if (view.draftReady && !view.creationDraft && initialGoal) view.setCreationDraft({ ...emptyTaskCreation(), goal: initialGoal });
  }, [view.draftReady, initialGoal]);
  const checks = taskFormAcceptance(artifacts, human, commands, testCwd);
  return <form className="work-task-form" onSubmit={(event) => {
    event.preventDefault();
    void (async () => {
      if (!await view.create({ goal: goal.trim(), constraints: lines(constraints), acceptance: checks })) return;
      view.setCreationDraft(null);
      try {
        await view.flushDrafts();
        onClose();
      } catch { /* Created task remains visible; never retry creation. */ }
    })();
  }}>
    <fieldset disabled={!view.draftReady || view.acting} style={{ border: 0, padding: 0, margin: 0, minWidth: 0, display: "grid", gap: 12 }}>
      {initialGoal ? <p className="hint">已有任务草稿会优先恢复，不会被对话输入覆盖。原对话输入仍保留；填写验收后才会创建，不会直接执行。</p> : null}
      <details className="task-advanced"><summary>从模板填写（可选）</summary>
        <div className="task-template-picker" role="group" aria-label="任务起点">
          {(Object.keys(TASK_TEMPLATES) as TaskTemplateId[]).map((id) => <button type="button" className={template === id ? "selected" : ""} key={id} disabled={view.locked} onClick={() => {
            const draft = TASK_TEMPLATES[id].draft;
            update({ goal: draft.goal, constraints: draft.constraints, artifacts: draft.artifacts, human: draft.human, template: id });
          }}>{TASK_TEMPLATES[id].label}</button>)}
        </div>
        <p className="hint">模板只填写草稿，不创建或执行。子目录必须已存在。</p>
      </details>
      <label>任务目标<textarea aria-label="任务目标" value={goal} onChange={(e) => update({ goal: e.target.value })} rows={2} required /></label>
      <label>产物路径 <small>相对工作区，每行一个，可留空</small><textarea aria-label="验收产物路径" placeholder="notes/work-plan.md" value={artifacts} onChange={(e) => update({ artifacts: e.target.value })} rows={2} /></label>
      <label>人工验收项 <small>每行一条，可留空</small><textarea aria-label="人工验收项" placeholder="计划中的步骤能直接执行" value={human} onChange={(e) => update({ human: e.target.value })} rows={2} /></label>
      <details className="task-advanced"><summary>约束与测试命令（可选）{lines(constraints).length || lines(commands).length ? " · 已填写" : ""}</summary>
        <label>约束 <small>每行一条，可留空</small><textarea aria-label="任务约束" value={constraints} onChange={(e) => update({ constraints: e.target.value })} rows={2} /></label>
        <label>必须通过的测试命令 <small>每行一条，可留空</small><textarea aria-label="验收测试命令" placeholder="pnpm test" value={commands} onChange={(e) => update({ commands: e.target.value })} rows={2} /></label>
        {lines(commands).length > 0 ? <label>测试目录 <small>相对工作区</small><input aria-label="验收测试目录" value={testCwd} onChange={(e) => update({ testCwd: e.target.value })} placeholder="." /></label> : null}
        <p className="hint">测试最后运行。之后再改文件、运行 Shell 或操作应用会使旧测试失效；同目录多条测试可能合成一条命令，按当前授权执行。</p>
      </details>
      <section className="task-create-checks" aria-label="创建前验收摘要">
        <strong>这项任务如何算完成</strong>
        {checks.length ? <ul>{checks.map((item) => <li key={item.id}>{item.method === "automatic" ? "程序核验：" : "你来审核："}{item.description}</li>)}</ul> : <p className="hint">至少填写一个产物、人工验收项或测试命令。</p>}
        <p className="hint">上述项目均为必需项。文件须本轮写入、读回并与当前磁盘一致。创建不执行，也不授予工具权限。</p>
      </section>
      <div className="work-task-buttons">
        <button className="btn-primary" type="submit" disabled={view.locked || !goal.trim() || !checks.length}>创建任务，不执行</button>
        <button type="button" onClick={onClose} disabled={view.acting}>关闭</button>
      </div>
    </fieldset>
    <p className="hint" role="status">{view.draftError ?? (view.draftSaving ? "保存任务草稿…" : view.draftReady ? "任务草稿已保存；关闭表单不会删除，下次打开可继续填写。" : "正在恢复任务草稿…")}</p>
  </form>;
}

function TaskArtifacts({ task, draft, onRun, locked }: { task: WorkTask; draft: WorkTaskDeliveryDraft | null; onRun: (id: string) => void; locked: boolean }) {
  const [preview, setPreview] = useState<WorkTaskArtifactPreview | null>(null);
  const [reading, setReading] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);
  useEffect(() => () => { ++request.current; }, []);
  const paths = [...new Set([
    ...task.acceptance.flatMap((item) => item.verification.kind === "artifact_exists" ? [item.verification.path] : []),
    ...(draft?.artifacts.map((item) => item.path) ?? []),
  ])];
  const read = async (path: string) => {
    const current = ++request.current;
    setReading(path);
    setError(null);
    setPreview(null);
    try {
      const result = await window.runloom.getWorkTaskArtifact({ id: task.id, expectedRevision: task.revision, path });
      if (current !== request.current) return;
      if (result.ok) setPreview(result.value);
      else setError(`${result.error.code}: ${result.error.message}`);
    } catch {
      if (current === request.current) setError("产物读取失败，请重新读取；不能据此认定文件不存在。");
    } finally {
      if (current === request.current) setReading(null);
    }
  };
  if (!paths.length) return null;
  return <section className="task-artifacts" aria-label="任务产物">
    <h3>产物</h3>
    <p className="hint">只读当前磁盘的文本，不调用模型；预览不是提交交付或质量验收。</p>
    {paths.map((path) => {
      const receipt = draft?.artifacts.find((item) => item.path === path);
      return <div className="task-artifact-row" key={path}>
        <div><code>{path}</code><small>{receipt ? `本轮写入${receipt.bytes === null ? "" : ` ${receipt.bytes} 字节`}` : "任务要求的文件 · 本轮写入尚未核实"}</small></div>
        <button type="button" disabled={locked || reading !== null} onClick={() => void read(path)}>{reading === path ? "正在读取…" : "查看产物"}</button>
        {receipt ? <button type="button" className="ghost" onClick={() => onRun(receipt.runId)}>执行回执</button> : null}
      </div>;
    })}
    {error ? <p role="alert" className="error">{error}</p> : null}
    {preview ? <div className="task-artifact-preview">
      <div className="card-head"><strong>{preview.path}</strong><button type="button" className="ghost" onClick={() => setPreview(null)}>收起</button></div>
      <p className="hint">读取于 {formatRecordTime(preview.readAt)}，{preview.bytes} 字节。再次修改后需要重新读取。</p>
      <p className={preview.matchesReceipt === false ? "work-task-notice" : "hint"}>{preview.matchesReceipt === true ? "当前内容与最新写入回执一致；内容质量仍需核对。" : preview.matchesReceipt === false ? "当前内容与最新写入回执不一致，文件可能已被修改。" : "没有可比对的最新哈希回执；此处只展示文件。"}</p>
      <pre tabIndex={0}>{preview.content}</pre>
    </div> : null}
  </section>;
}

function TaskDetail({ task, view, onRun, onCompose, heading = true }: { task: WorkTask; view: WorkTaskView; onRun: (id: string) => void; onCompose?: () => void; heading?: boolean }) {
  const [summary, setSummary] = useState(task.delivery?.summary ?? "");
  const [artifacts, setArtifacts] = useState(task.delivery?.artifactRefs.join("\n") ?? "");
  const [unresolved, setUnresolved] = useState(task.delivery?.unresolved.join("\n") ?? "");
  const [observed, setObserved] = useState<WorkTaskObservedOutcome>("still_unknown");
  const [note, setNote] = useState("");
  const [receiptRead, setReceiptRead] = useState(false);
  const [receiptError, setReceiptError] = useState<string | null>(null);
  const [cancelPreview, setCancelPreview] = useState(false);
  const [reworkPreview, setReworkPreview] = useState(false);
  const [humanPreview, setHumanPreview] = useState<{ id: string; decision: "passed" | "failed" } | null>(null);
  const [draft, setDraft] = useState<WorkTaskDeliveryDraft | null>(null);
  const [draftError, setDraftError] = useState<string | null>(null);
  const edited = useRef({ summary: false, artifacts: false });
  const actions = taskActions(task);
  const latest = task.runIds.at(-1);
  useEffect(() => {
    let active = true;
    if (!latest || task.status === "running") return;
    void window.runloom.getWorkTaskDeliveryDraft({ id: task.id, expectedRevision: task.revision }).then((result) => {
      if (!active) return;
      if (!result.ok) {
        setDraftError(`${result.error.code}: ${result.error.message}`);
        return;
      }
      setDraft(result.value);
      if (task.delivery === null && actions.delivery) {
        if (!edited.current.summary) setSummary(result.value.summary);
        if (!edited.current.artifacts) setArtifacts(result.value.artifacts.map((item) => item.path).join("\n"));
      }
    }).catch(() => {
      if (active) setDraftError("本轮草稿读取失败，可以手动填写；不会使用旧 Run 代替。");
    });
    return () => { active = false; };
  }, [task.id, task.revision, latest, task.status, task.delivery, actions.delivery]);

  const inspectLatest = async () => {
    if (!latest) {
      setReceiptError("没有关联 Run 回执；请核对磁盘或外部应用后报告。");
      setReceiptRead(true);
      return;
    }
    try {
      const response = await window.runloom.getRun(latest);
      if (!response.ok) {
        setReceiptError(`回执不可用：${response.message}。请直接核对实际效果。`);
        setReceiptRead(true);
        return;
      }
      if (!response.run || !isTaskRun(task, response.run)) {
        setReceiptError("回执缺失或归属不符，不能作为本任务证据；请核对实际效果。");
        setReceiptRead(true);
        return;
      }
      setReceiptRead(true);
      onRun(latest);
    } catch {
      setReceiptError("未读到回执，请重新读取；也可以直接核对实际效果并报告。");
      setReceiptRead(true);
    }
  };

  return <div className="work-task-detail">
    <div className="work-task-title">{heading ? <h2>{task.goal}</h2> : null}<span className={`work-task-status task-${task.status}`}>{taskStatusLabels[workTaskPhase(task)]}</span></div>
    <p className="task-next-step">下一步：{taskNextAction(task)}。{workTaskPhase(task) === "paused" ? "需要继续时另开一轮；本轮结束不代表交付通过。" : ""}</p>
    {taskVerificationSummary(task) ? <p className="work-task-notice" role="status">{taskVerificationSummary(task)}</p> : null}
    {actions.run && onCompose ? <div className="work-task-buttons"><button className="btn-primary" disabled={view.locked} onClick={onCompose}>{workTaskPhase(task) === "ready" ? "回到对话，开始任务" : "回到对话，补充要求并继续"}</button></div> : null}
    <TaskArtifacts task={task} draft={draft} onRun={onRun} locked={!view.enabled || view.loading || view.error !== null} />
    <section><h3>验收标准</h3>
      <ul className="work-task-criteria">{task.acceptance.map((criterion) => <li key={criterion.id}>
        <div><strong>{criterion.description}</strong><span>{criterionStatusLabels[criterion.status]}</span></div>
        <small>{criterion.method === "human" ? "人工判断" : "程序核验"} · {criterion.required ? "必需" : "可选"}{criterion.verification.kind === "artifact_exists" ? ` · ${criterion.verification.path}` : criterion.verification.kind === "shell_exit_zero" ? ` · ${criterion.verification.command} (${criterion.verification.cwd})` : ""}</small>
        {criterion.note ? <p className="hint">{criterion.note}</p> : null}
        {criterion.evidenceRefs.length ? <details><summary>验收证据</summary><pre className="record-preview">{JSON.stringify(task.delivery?.evidence.filter((evidence) => criterion.evidenceRefs.includes(evidence.id)) ?? [], null, 2)}</pre></details> : null}
        {actions.accept && criterion.method === "human" ? <div className="work-task-buttons"><button disabled={view.locked} onClick={() => setHumanPreview({ id: criterion.id, decision: "passed" })}>通过此项</button><button disabled={view.locked} onClick={() => setHumanPreview({ id: criterion.id, decision: "failed" })}>此项未通过</button></div> : null}
      </li>)}</ul>
      {humanPreview ? <form className="work-task-form work-task-confirm" onSubmit={(event) => {
        event.preventDefault();
        void view.accept(humanPreview.id, humanPreview.decision, note);
      }}>
        <p>确认将「{task.acceptance.find((item) => item.id === humanPreview.id)?.description}」记为{humanPreview.decision === "passed" ? "人工通过" : "未通过"}？这不是程序核验。</p>
        <label>验收说明 <small>可留空</small><textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} /></label>
        <div className="work-task-buttons"><button className="btn-primary" disabled={view.locked} type="submit">确认验收决定</button><button type="button" onClick={() => setHumanPreview(null)}>返回</button></div>
      </form> : null}
    </section>
    {actions.run && !onCompose ? <form className="work-task-form" onSubmit={(event) => {
      event.preventDefault();
      void view.run(view.instruction);
    }}>
      <label>本轮补充指令 <small>可留空，默认使用任务目标；启动失败会保留</small><textarea aria-label="本轮任务指令" disabled={view.acting || view.loading || task.status === "running"} rows={2} value={view.instruction} onChange={(e) => view.setInstruction(e.target.value)} /></label>
      <div className="work-task-buttons"><button className="btn-primary" disabled={view.locked} type="submit">{workTaskPhase(task) === "ready" ? "开始执行" : "开始下一轮"}</button></div>
      <p className="hint">开启新 Run，不重放之前的工具。工具按当前授权执行；本轮结束不会自动标为验收通过。</p>
    </form> : null}
    {task.delivery ? <section><h3>{["paused", "running", "needs_review"].includes(workTaskPhase(task)) ? "上次交付（已退回，需重新提交）" : "当前交付"}</h3><pre>{task.delivery.summary}</pre>{task.delivery.artifactRefs.length ? <ul>{task.delivery.artifactRefs.map((ref, index) => <li key={index}><code>{ref}</code></li>)}</ul> : null}{task.delivery.unresolved.length ? <div className="work-task-warning"><strong>未解决事项</strong><ul>{task.delivery.unresolved.map((item, index) => <li key={index}>{item}</li>)}</ul></div> : null}</section> : null}
    {actions.rework ? <button disabled={view.locked} onClick={() => setReworkPreview(true)}>退回修改…</button> : null}
    {reworkPreview ? <div className="work-task-confirm" role="group" aria-label="退回修改确认"><p>清空本轮所有验收结论，保留上次交付与执行回执，仅回到暂停。不调用模型、不重放工具；下一轮要单独启动，交付后重新验收。</p><div className="work-task-buttons"><button disabled={view.locked} onClick={() => void view.rework()}>确认退回修改</button><button onClick={() => setReworkPreview(false)}>返回验收</button></div></div> : null}
    {actions.delivery ? <details className="work-task-delivery" open={task.delivery === null}>
      <summary>{task.delivery ? "重新提交交付（重置验收）" : "提交交付与验收"}</summary>
      <form className="work-task-form" onSubmit={(event) => {
        event.preventDefault();
        void view.deliver(summary.trim(), lines(artifacts), lines(unresolved));
      }}>
        {draft ? <div className="delivery-draft-note">
          <p>本轮文件路径来自成功回执；结论是助手声明，仍需你核对。</p>
          {draft.summaryTruncated ? <p className="work-task-notice">助手结论预览已截断，请补全后提交。</p> : null}
          {draft.warning ? <p className="work-task-notice">{draft.warning}</p> : null}
          <button type="button" className="ghost" disabled={view.locked || (!draft.summary && !draft.artifacts.length)} onClick={() => {
            edited.current = { summary: true, artifacts: true };
            setSummary(draft.summary);
            setArtifacts(draft.artifacts.map((item) => item.path).join("\n"));
          }}>用本轮草稿替换表单</button>
        </div> : null}
        {draftError ? <p className="work-task-notice" role="status">{draftError}</p> : null}
        <label>交付结论<textarea aria-label="交付结论" rows={3} value={summary} onChange={(e) => {
          edited.current.summary = true;
          setSummary(e.target.value);
        }} required /></label>
        <label>产物引用 <small>每行一条，仅作交付声明</small><textarea aria-label="交付产物引用" rows={2} value={artifacts} onChange={(e) => {
          edited.current.artifacts = true;
          setArtifacts(e.target.value);
        }} /></label>
        <label>未解决事项 <small>每行一条，可留空</small><textarea aria-label="未解决事项" rows={2} value={unresolved} onChange={(e) => setUnresolved(e.target.value)} /></label>
        <p className="hint">{workTaskPhase(task) === "paused" && task.delivery ? "以上沿用上次交付作为草稿，请按本轮实际结果核对。" : ""}不从助手文本生成证据。提交后后端核验自动项；再次提交会清空之前的验收结果。</p>
        <button className="btn-primary" disabled={view.locked || !summary.trim()} type="submit">{task.delivery ? "重置验收并提交" : "提交交付，核验自动项"}</button>
      </form>
    </details> : null}
    {actions.reconcile ? <section className="work-task-warning task-reconciliation"><h3>先核对未知效果</h3>
      <p>不会自动重做。先阅读最新回执，再自行核对文件或外部应用；下面记录的是你的报告，不是程序验证或工具授权。</p>
      <button disabled={view.loading} onClick={() => void inspectLatest()}>阅读最新回执</button>
      {receiptError ? <p role="status">{receiptError}</p> : null}
      <form className="work-task-form" onSubmit={(e) => e.preventDefault()}>
        <label>实际观察<select aria-label="效果核对结论" value={observed} onChange={(e) => setObserved(e.target.value as WorkTaskObservedOutcome)}><option value="still_unknown">仍然不确定</option><option value="applied">已生效</option><option value="partially_applied">部分生效</option><option value="not_applied">未生效（我的判断）</option></select></label>
        <label>核对说明<textarea aria-label="效果核对说明" rows={3} value={note} onChange={(e) => setNote(e.target.value)} placeholder="核对了什么、看到了什么、还不确定什么" required /></label>
        <div className="work-task-buttons"><button className="btn-primary" disabled={view.locked || !receiptRead || !note.trim() || observed === "still_unknown"} onClick={() => void view.reconcile(observed, "continue", note.trim())}>记录核对，回到暂停</button><button disabled={view.locked || !receiptRead || !note.trim()} onClick={() => setCancelPreview(true)}>记录核对并取消…</button></div>
        <p className="hint">仍然不确定时不能继续。回到暂停后不会启动模型，要另外点击开始下一轮。</p>
      </form>
    </section> : null}
    <details className="task-technical"><summary>执行记录、约束与技术详情</summary>
      <div className="hint">版本 {task.revision} · 更新于 {formatRecordTime(task.updatedAt)}<br /><code>{task.id}</code></div>
      <TaskContinuation task={task} onRun={onRun} />
      {task.constraints.length ? <section><h3>约束</h3><ul>{task.constraints.map((constraint, index) => <li key={index}>{constraint}</li>)}</ul></section> : null}
      {task.runIds.length ? <section><h3>关联执行</h3><div className="work-task-run-list">{[...task.runIds].reverse().map((id) => <button className="ghost" key={id} onClick={() => onRun(id)}>{id === latest ? "最新执行" : "历史执行"}<code>{id}</code><Icon name="chevron" size={12} /></button>)}</div></section> : null}
    </details>
    {task.reconciliations.length ? <details><summary>人工核对历史 · 不作为自动验收证据</summary>{task.reconciliations.map((report) => <div className="work-task-report" key={report.id}><strong>{({ applied: "已生效", partially_applied: "部分生效", not_applied: "报告未生效", still_unknown: "仍未知" })[report.observedOutcome]}</strong><p>{report.note}</p><small>{report.decision === "continue" ? "决定回到暂停" : "决定取消"} · {formatRecordTime(report.confirmedAt)}</small><code>{report.runId}</code></div>)}</details> : null}
    {actions.cancel ? <button className="ghost" disabled={view.locked} onClick={() => setCancelPreview(true)}>取消此任务…</button> : null}
    {cancelPreview ? <div className="work-task-confirm" role="group" aria-label="取消任务确认"><p>确认取消这项任务？已发生的效果不会撤回。{actions.reconcile ? "同时保存上方核对结论与说明。" : ""}</p><div className="work-task-buttons"><button className="btn-secondary" disabled={view.locked || (actions.reconcile && (!receiptRead || !note.trim()))} onClick={() => {
      if (actions.reconcile) void view.reconcile(observed, "cancel", note.trim());
      else void view.cancel();
    }}>确认取消任务</button><button onClick={() => setCancelPreview(false)}>保留任务</button></div></div> : null}
  </div>;
}

export function WorkTasksPanel({ view, onRun, createRequest = 0, initialGoal = "", focused = false, onCompose, onCreated }: { view: WorkTaskView; onRun: (id: string) => void; createRequest?: number; initialGoal?: string; focused?: boolean; onCompose?: () => void; onCreated?: () => void }) {
  const [creating, setCreating] = useState(view.creationDraft !== null && !focused);
  const panel = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (createRequest <= 0) return;
    setCreating(true);
    panel.current?.scrollIntoView({ block: "start" });
  }, [createRequest]);
  useEffect(() => {
    if (view.draftReady && view.creationDraft && !focused) setCreating(true);
  }, [view.draftReady, focused]);
  return <section ref={panel} className={focused && !creating ? "work-tasks" : "card work-tasks"} aria-label={focused && !creating ? "验收与核对" : "工作任务"}>
    <div className="card-head">
      {focused && !creating ? null : <span>{creating ? "创建任务" : "本对话的工作任务"}</span>}
      <div className="work-task-buttons">
        <button className="ghost" disabled={view.loading || view.acting} onClick={view.reread}>重新读取</button>
        {!focused && !creating ? <button disabled={view.locked} onClick={() => setCreating(true)}>创建工作任务</button> : null}
      </div>
    </div>
    {!focused && !creating ? <p className="hint">当前对话的最近 20 项任务。与定时提醒分开；窗口关闭不保证继续执行。</p> : null}
    {!view.enabled ? <p className="muted">未配置工作区，工作任务不可用。</p> : null}
    {view.error ? <p className="error" role="alert">{view.error}{view.task ? "（下方为旧内容，操作已停用）" : ""}</p> : null}
    {view.notice ? <p className="work-task-notice" role="status">{view.notice}</p> : null}
    {view.draftError ? <div className="error" role="alert">{view.draftError}<button type="button" onClick={view.retryDrafts}>重试任务草稿保存</button></div> : null}
    {view.loading ? <p className="muted">正在读取最新任务…</p> : null}
    {creating ? <CreateTask key={createRequest} view={{ ...view, create: async (input) => {
      const ok = await view.create(input);
      if (ok) onCreated?.();
      return ok;
    } }} initialGoal={initialGoal} onClose={() => setCreating(false)} /> : null}
    {!creating && !focused && view.tasks.length ? <div className="work-task-list" role="group" aria-label="选择工作任务">{view.tasks.map((item) => <button key={item.id} disabled={view.acting} className={view.task?.id === item.id ? "selected" : ""} onClick={() => view.select(item.id)}><span>{item.goal}</span><small>{taskStatusLabels[workTaskPhase(item)]}</small></button>)}</div> : !creating && !view.task && !view.loading && !view.error && view.enabled ? <p className="muted">还没有工作任务。需要执行并验收时再显式创建，普通对话照常使用。</p> : null}
    {!creating && view.task ? <TaskDetail key={`${view.task.id}:${view.task.revision}`} task={view.task} view={view} onRun={onRun} heading={!focused} {...(onCompose ? { onCompose } : {})} /> : null}
  </section>;
}

function notificationText(notification: TaskNotification | null): string {
  if (notification === null) return "未安排系统通知";
  switch (notification.status) {
    case "submitted": return "已提交系统通知，不代表你已看到";
    case "omitted": return "前台省略，未向系统提交";
    case "failed": return "系统通知提交失败";
    case "pending": return "等待提交系统通知";
  }
}

export function taskResultPresentation(task: TaskRecordV4, now = new Date()): { kind: string; status: string; notification: string; body: string } {
  const shown = arrangementDisplayStatus(task);
  const body = task.resultText?.trim() || (shown === "failed" ? "任务执行失败，详情在收件箱。" : shown === "interrupted" ? "执行中断，结果尚未确定；不会自动重做。" : "没有保存结果正文，请查看详情。");
  return { kind: automationArrangementLabel(task.arrangement), status: scheduleStatusLabel(shown, task.runAt, now, task.arrangement?.kind), notification: notificationText(task.notification), body };
}

export function TaskInbox({ enabled, busy, canAcknowledge = true, focus, onResultsRead, onResultOpened }: {
  enabled: boolean; busy: boolean; canAcknowledge?: boolean; focus?: { taskId: string; sequence: number } | null;
  onResultsRead?: () => void; onResultOpened?: (task: TaskRecordV4) => void;
}) {
  const [page, setPage] = useState<TaskListV3 | null>(null);
  const [detail, setDetail] = useState<TaskRecordV4 | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(false);
  const [working, setWorking] = useState(false);
  const generation = useRef(0);
  const openedFocus = useRef<number | null>(null);
  const detailElement = useRef<HTMLElement | null>(null);

  const reload = async () => {
    const request = ++generation.current;
    setLoading(true);
    setError("");
    setDetail(null);
    try {
      const result = await window.runloom.getTaskInbox();
      if (request !== generation.current) return;
      if (result.ok) {
        setPage(result.value);
        onResultsRead?.();
      } else {
        setPage(null);
        setError(`${result.error.code}: ${result.error.message}`);
      }
    } catch (cause) {
      if (request === generation.current) {
        setPage(null);
        setError(`结果读取失败：${String(cause)}`);
      }
    } finally {
      if (request === generation.current) setLoading(false);
    }
  };

  useEffect(() => {
    if (enabled) void reload();
    else {
      setPage(null);
      setDetail(null);
      setError("");
      setLoading(false);
    }
    return () => { generation.current++; };
  }, [enabled]);

  const open = async (id: string) => {
    if (working || loading) return;
    const request = ++generation.current;
    setWorking(true);
    setError("");
    setNotice("");
    setDetail(null);
    try {
      const result = await window.runloom.getScheduledTask(id);
      if (request !== generation.current) return;
      if (result.ok) {
        setDetail(result.value);
        onResultOpened?.(result.value);
        onResultsRead?.();
      } else {
        setError(`${result.error.code}: ${result.error.message}`);
      }
    } catch (cause) {
      if (request === generation.current) setError(`详情读取失败：${String(cause)}`);
    } finally {
      if (request === generation.current) setWorking(false);
    }
  };

  const acknowledge = async () => {
    if (!detail || !canAcknowledge || busy || working || detail.acknowledgedAt !== null) return;
    const id = detail.id;
    setWorking(true);
    setError("");
    setNotice("");
    try {
      const result = await window.runloom.acknowledgeTaskResult(id);
      if (!result.ok) {
        setError(`${result.error.code}: ${result.error.message}`);
        return;
      }
      setNotice("已标为已读。原始结果仍保留；不会重新执行任务。");
      await reload();
    } catch (cause) {
      setDetail(null);
      setError(`标记未得到确认，请刷新核对，不会自动重试：${String(cause)}`);
    } finally {
      setWorking(false);
    }
  };

  useEffect(() => {
    if (enabled && focus && !working && !loading && openedFocus.current !== focus.sequence) {
      openedFocus.current = focus.sequence;
      void open(focus.taskId);
    }
  }, [enabled, focus?.sequence, working, loading]);

  const presentation = detail ? taskResultPresentation(detail) : null;
  useEffect(() => {
    if (detail && focus?.taskId === detail.id) detailElement.current?.scrollIntoView({ block: "nearest" });
  }, [detail?.id, focus?.sequence]);
  const clock = reminderClock();

  return <section id="scheduled-results" className="card task-inbox" aria-label="刚刚触发">
    <div className="card-head"><span>刚刚触发</span><button className="btn-secondary" disabled={!enabled || loading || working} onClick={() => void reload()}>刷新结果</button></div>
    <p className="hint">提醒、日报、资讯和定时 Skill 的结果都在这里。没有变化的检查可不通知；失败与中断不会被当成“没有内容”。</p>
    {!enabled ? <p className="hint">当前未连接工作区，不能读取定时结果。</p> : null}
    {loading ? <p role="status">正在读取结果…</p> : null}
    {error ? <p className="error" role="alert">{error}。读取失败不代表没有结果。</p> : null}
    {notice ? <p role="status">{notice}</p> : null}
    {enabled && !loading && !error && page?.tasks.length === 0 ? <p>没有未读的定时结果。排期中的任务不在此列表。</p> : null}
    {page?.tasks.map((task) => {
      const line = inboxPrimaryLine(task, clock);
      return <div className="capability-row" key={task.id}>
        <div>
          <strong>{line.subject}</strong>
          <p>{line.when} · {line.status}</p>
          {task.error ? <p className="error">{humanFacingTitle(task.error.messagePreview, "执行没有完成，打开详情查看原因。")}</p> : null}
        </div>
        <button className="ghost" disabled={working || loading} onClick={() => void open(task.id)}>查看结果</button>
      </div>;
    })}
    {page?.truncated ? <p className="hint">只显示最近 50 条未读结果；标为已读后刷新可查看更早的记录。</p> : null}
    {detail && presentation ? <section ref={detailElement} className="card" aria-label="定时结果详情">
      <div className="card-head"><span>{presentation.kind} · {presentation.status}</span><button className="ghost" disabled={working} onClick={() => {
        setDetail(null);
        setError("");
      }}>收起</button></div>
      <p>{detail.prompt}</p>
      <dl className="session-facts"><dt>排期时间</dt><dd>{localWhen(detail.runAt, clock)}</dd><dt>实际开始</dt><dd>{detail.startedAt ? localWhen(detail.startedAt, clock) : "未记录"}</dd><dt>结束时间</dt><dd>{detail.finishedAt ? localWhen(detail.finishedAt, clock) : "未记录"}</dd><dt>通知</dt><dd>{presentation.notification}</dd><dt>已读</dt><dd>{detail.acknowledgedAt ? localWhen(detail.acknowledgedAt, clock) : "尚未标为已读"}</dd></dl>
      <details><summary>高级：诊断信息</summary><p>{detail.runAt}</p><code>{detail.id}</code></details>
      {detail.startedAt && Date.parse(detail.startedAt) - Date.parse(detail.runAt) > 1_000 ? <p className="hint">实际开始晚于排期；此结果不是准点执行的证明。</p> : null}
      {detail.resultText !== null ? <MessageContent text={detail.resultText} /> : <p className="hint">没有保存结果正文。</p>}
      {detail.error ? <p className="error" role="alert">{detail.error.code}: {detail.error.message}</p> : null}
      {detail.notification?.status === "failed" ? <p className="error">系统通知提交失败，结果仍保留。请核对通知权限和组件；不会因此重新执行任务。<NotificationSettingsButton /></p> : null}
      <p className="hint">执行结束不等于内容质量已通过；提交系统通知不等于收到或已读。中断的任务不会从这里自动重放。</p>
      {canAcknowledge ? <button className="ghost" disabled={busy || working || detail.acknowledgedAt !== null} onClick={() => void acknowledge()}>标为已读</button> : <p className="hint">任务能力已关闭，仍可查看保存的结果；需要标为已读时请开启任务能力。</p>}
    </section> : null}
  </section>;
}

export function SavedTaskNoticeView({ task, onOpen, onDismiss }: { task: TaskRecordV4; onOpen: (taskId: string) => void; onDismiss: () => void }) {
  const { kind, status, notification } = taskResultPresentation(task);
  const reminder = task.status === "completed" && task.arrangement?.kind === "reminder"
    ? (task.resultText?.trim() || task.prompt).replace(/[\u0000-\u001F\u007F]+/g, " ").replace(/\s+/g, " ").trim()
    : "";
  const characters = Array.from(reminder);
  const title = reminder ? characters.length > 42 ? `${characters.slice(0, 41).join("")}…` : reminder : taskNotificationCopy(task).title;
  const finishedAt = task.finishedAt && Number.isFinite(Date.parse(task.finishedAt)) ? task.finishedAt : null;
  const timestamp = finishedAt ?? (Number.isFinite(Date.parse(task.runAt)) ? task.runAt : null);
  const localTime = timestamp ? new Intl.DateTimeFormat("zh-CN", {
    year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "short",
  }).format(new Date(timestamp)) : null;
  const time = timestamp ? <>{finishedAt ? "结束时间" : "计划时间"} <time dateTime={timestamp}>{localTime}</time>{!finishedAt ? "（结束时间未记录）" : ""}</> : "时间未记录";
  return <div className="review-notice saved-task-notice" role="status" aria-label="已保存的定时结果">
    <p className="saved-task-notice-title">{title}</p>
    <p className="saved-task-notice-meta">{kind} · {status} · {time}</p>
    {task.notification ? <p className={task.notification.status === "failed" ? "error" : "hint"}>{notification}</p> : null}
    {task.notification?.status === "failed" ? <p className="hint">到期结果已保存，但系统通知未提交成功。请核对通知权限和组件；不会重新执行任务。<NotificationSettingsButton /></p> : null}
    <div className="saved-task-notice-actions">
      <button type="button" className="btn-primary" onClick={() => {
        onOpen(task.id);
        onDismiss();
      }}>查看</button>
      <button type="button" className="ghost" aria-label="收起定时结果提示，不标为已读" onClick={onDismiss}>收起</button>
    </div>
  </div>;
}

export function SavedTaskNotice({ enabled, workspaceRoot, refreshSequence, onOpen, onDismiss }: {
  enabled: boolean; workspaceRoot: string; refreshSequence: number; onOpen: (taskId: string) => void; onDismiss?: () => void;
}) {
  const [task, setTask] = useState<TaskRecordV4 | null>(null);
  const [error, setError] = useState("");
  const dismissals = useMemo(() => createTaskNoticeDismissals({
    getItem: (key) => window.localStorage.getItem(key),
    setItem: (key, value) => window.localStorage.setItem(key, value),
  }, workspaceRoot), [workspaceRoot]);
  useEffect(() => {
    if (!enabled) {
      setTask(null);
      setError("");
      return;
    }
    const reader = createSavedTaskNoticeReader(window.runloom, setTask, setError, dismissals.has);
    const onFocus = () => {
      if (!document.hidden) void reader.refresh();
    };
    onFocus();
    const timer = window.setInterval(onFocus, 15_000);
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    return () => {
      reader.dispose();
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
    };
  }, [enabled, refreshSequence, dismissals]);
  if (!enabled) return null;
  if (error) return <div className="attention-summary" role="status"><span>{error}</span></div>;
  if (!task || dismissals.has(task)) return null;
  return <SavedTaskNoticeView task={task} onOpen={onOpen} onDismiss={() => {
    dismissals.dismiss(task);
    setTask(null);
    onDismiss?.();
  }} />;
}

export function ReminderHome({ rows, other, truncated, loading, error, pendingCancel, working, cancelling, onCancel, onConfirmCancel, onDismissCancel }: {
  rows: readonly ReminderDisplayRow[]; other: number; truncated: boolean; loading: boolean; error: string;
  pendingCancel: ReminderDisplayRow | null; working: boolean; cancelling?: boolean;
  onCancel: (row: ReminderDisplayRow) => void; onConfirmCancel: () => void; onDismissCancel: () => void;
}) {
  return <section className="card" aria-label="我的提醒">
    <div className="card-head"><span>我的提醒</span></div>
    <p className="hint">已经设好的提醒在这里。到点后的结果在下面，不用再进设置。</p>
    {loading ? <p role="status">正在读取提醒…</p> : null}
    {error ? <p className="error" role="alert">{error}。读取失败不代表没有提醒。</p> : null}
    {!loading && !error && rows.length === 0 ? <p>还没有提醒。在对话里直接说，例如「每天 9:00 提醒我喝水」。</p> : null}
    {rows.map((row) => <div className="capability-row" key={`${row.kind}:${row.id}`}>
      <div><strong>{row.subject}</strong><p>{row.when} · {row.status}</p></div>
      {row.canCancel ? <button type="button" className="ghost" disabled={working} onClick={() => onCancel(row)}>取消提醒…</button> : null}
    </div>)}
    {truncated ? <p className="hint">只显示最近的一部分安排。</p> : null}
    {other > 0 ? <p className="hint">另有 {other} 条其他定时安排，在「定时安排与订阅」里查看。</p> : null}
    {pendingCancel ? <div className="memory-setup-preview" role="group" aria-label="取消提醒确认">
      <strong>取消「{pendingCancel.subject}」？</strong>
      <p>只停止以后的提醒，不会撤回已经弹出的通知，也不会重做已经发生的结果。</p>
      <div className="memory-actions">
        <button type="button" disabled={working} onClick={onConfirmCancel}>确认取消</button>
        <button type="button" className="ghost" disabled={cancelling ?? working} onClick={onDismissCancel}>先不要</button>
      </div>
    </div> : null}
  </section>;
}

export function RemindersPanel({ enabled, busy, identity, refreshSequence }: { enabled: boolean; busy: boolean; identity: string; refreshSequence: number }) {
  const [rows, setRows] = useState<ReminderDisplayRow[]>([]);
  const [other, setOther] = useState(0);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [working, setWorking] = useState(false);
  const [pendingCancel, setPendingCancel] = useState<ReminderDisplayRow | null>(null);
  const generation = useRef(0);
  const context = useRef(identity);
  const lastRefresh = useRef(refreshSequence);
  context.current = identity;

  const reload = async () => {
    const request = ++generation.current;
    const captured = context.current;
    setLoading(true);
    setError("");
    try {
      const result = await window.runloom.getAutomationOverview();
      if (captured !== context.current || request !== generation.current) return;
      if (!result.ok) {
        setRows([]);
        setOther(0);
        setError(`${result.error.code}: ${result.error.message}`);
        return;
      }
      const view = reminderRows(result.value, reminderClock());
      setRows(view.rows);
      setOther(view.other);
      setTruncated(result.value.truncated);
    } catch {
      if (captured === context.current && request === generation.current) {
        setRows([]);
        setOther(0);
        setError("提醒读取失败，不代表没有提醒。请稍后重试。");
      }
    } finally {
      if (captured === context.current && request === generation.current) setLoading(false);
    }
  };

  useEffect(() => {
    if (!enabled) {
      setRows([]);
      setOther(0);
      setError("");
      setLoading(false);
      return () => { generation.current += 1; };
    }
    setPendingCancel(null);
    void reload();
    const unsubscribe = window.runloom.onMessage((message) => {
      if ((message.type === "state" && message.state.kind === "idle") || message.type === "task-result-available") void reload();
    });
    return () => {
      generation.current += 1;
      unsubscribe();
    };
  }, [enabled, identity]);

  useEffect(() => {
    if (!enabled || lastRefresh.current === refreshSequence) return;
    lastRefresh.current = refreshSequence;
    void reload();
  }, [enabled, refreshSequence]);

  const confirmCancel = async () => {
    if (!pendingCancel || busy || working) return;
    const action: AutomationScheduleAction = { id: pendingCancel.id, kind: pendingCancel.kind === "once" ? "once" : "recurring", action: "cancel" };
    const captured = context.current;
    setWorking(true);
    setError("");
    try {
      const result = await window.runloom.changeAutomationSchedule(action);
      if (captured !== context.current) return;
      if (!result.ok) {
        setError(`${result.error.code}: ${result.error.message}`);
      } else {
        setPendingCancel(null);
        await reload();
      }
    } catch {
      if (captured === context.current) setError("取消结果未确认，请刷新核对；不会自动重试。");
    } finally {
      if (captured === context.current) setWorking(false);
    }
  };

  return !enabled
    ? <section className="card" aria-label="我的提醒"><p className="hint">当前没有工作区，还不能查看提醒。</p></section>
    : <ReminderHome rows={rows} other={other} truncated={truncated} loading={loading} error={error} pendingCancel={pendingCancel} working={busy || working} cancelling={working} onCancel={setPendingCancel} onConfirmCancel={() => void confirmCancel()} onDismissCancel={() => setPendingCancel(null)} />;
}
