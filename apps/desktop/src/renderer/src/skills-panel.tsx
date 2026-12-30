import type {
  AutomationOverview, AutomationScheduleAction, PomodoroStatus, RecipeChange,
  RecipeEntry, RssAction, RssInbox, RssView, ScheduleSkillInput, SkillSummary,
} from "@serika/assistant";
import { Timer } from "lucide-react";
import React, { useEffect, useRef, useState } from "react";
import { humanFacingTitle, type RendererApi, type RssWorkerResponse } from "../../shared/ui-contract.js";
import { submitCreation } from "./creation-operation.js";
import { MessageContent } from "./markdown.js";
import { FailureAlert } from "./personal/conversation.js";
import { localWhen, reminderClock, scheduleStatusLabel } from "./reminder-copy.js";
import { automationArrangementLabel } from "./work-tasks.js";

export { automationArrangementLabel };

export interface SkillScheduleDraft {
  skillId: string; input: string; kind: "once" | "daily" | "weekly";
  date: string; time: string; weekday: number; utcOffset: string;
}

export function skillSchedulePreview(skills: SkillSummary[], draft: SkillScheduleDraft, now = Date.now()): {
  input: ScheduleSkillInput; label: string; hash: string;
} {
  const skill = skills.find((item) => item.id === draft.skillId);
  if (!skill || skill.kind !== "text" || skill.tools.length > 0) throw new Error("请选择已登记的无工具文本 Skill；记忆整理不支持排期。");
  if (!draft.input.trim() || new TextEncoder().encode(draft.input).length > 4096) throw new Error("请填写输入，最多 4 KiB。");
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(draft.time)) throw new Error("请选择有效时间。");
  const offset = /^([+-])(\d{2}):([0-5]\d)$/.exec(draft.utcOffset);
  if (!offset || Number(offset[2]) > 14 || (Number(offset[2]) === 14 && Number(offset[3]) !== 0)) throw new Error("UTC 偏移必须在 -14:00 到 +14:00 之间。");
  const base = { id: skill.id, expectedHash: skill.hash, input: draft.input };
  if (draft.kind === "once") {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(draft.date)) throw new Error("请选择日期。");
    const runAt = `${draft.date}T${draft.time}:00${draft.utcOffset}`;
    const timestamp = Date.parse(runAt);
    const calendar = new Date(`${draft.date}T00:00:00.000Z`);
    if (!Number.isFinite(timestamp) || !Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0, 10) !== draft.date || timestamp <= now) {
      throw new Error("请选择未来的有效日期和时间。");
    }
    return { input: { ...base, runAt }, hash: skill.hash, label: `${draft.date} ${draft.time}（固定 UTC${draft.utcOffset}）执行一次` };
  }
  if (draft.kind !== "daily" && draft.kind !== "weekly") throw new Error("请选择单次、每天或每周。");
  if (draft.kind === "weekly" && (!Number.isInteger(draft.weekday) || draft.weekday < 1 || draft.weekday > 7)) throw new Error("请选择星期。");
  const recurrence = draft.kind === "daily"
    ? { kind: "daily" as const, time: draft.time, utcOffset: draft.utcOffset }
    : { kind: "weekly" as const, time: draft.time, utcOffset: draft.utcOffset, weekday: draft.weekday };
  const days = ["", "一", "二", "三", "四", "五", "六", "日"];
  return {
    input: { ...base, recurrence }, hash: skill.hash,
    label: `${draft.kind === "daily" ? "每天" : `每周${days[draft.weekday]}`} ${draft.time}（固定 UTC${draft.utcOffset}，不跟随夏令时）`,
  };
}

export const automationStatuses: Record<string, string> = {
  starting: "启动中", running: "正在执行", completed: "执行结束，质量未审核", failed: "执行失败",
  cancelled: "已取消", skipped: "已跳过", scheduled: "已排期，尚未执行", interrupted: "执行中断，效果未确定",
  active: "按计划执行", paused: "已暂停",
};

export function AutomationPanel({ busy, identity, onRun, refreshSequence }: { busy: boolean; identity: string; onRun: (runId: string) => void; refreshSequence: number }) {
  const [view, setView] = useState<AutomationOverview | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(false);
  const [working, setWorking] = useState(false);
  const [draft, setDraft] = useState<SkillScheduleDraft>({ skillId: "", input: "", kind: "once", date: "", time: "09:00", weekday: 1, utcOffset: "+08:00" });
  const [preview, setPreview] = useState<ReturnType<typeof skillSchedulePreview> | null>(null);
  const [change, setChange] = useState<AutomationScheduleAction | null>(null);
  const generation = useRef(0);
  const context = useRef(identity);
  const lastRefresh = useRef(refreshSequence);
  const inFlight = useRef(false);
  context.current = identity;

  const reload = async () => {
    const request = ++generation.current;
    const captured = context.current;
    setLoading(true);
    setError("");
    setPreview(null);
    try {
      const result = await window.runloom.getAutomationOverview();
      if (captured !== context.current || request !== generation.current) return;
      if (result.ok) {
        setView(result.value);
      } else {
        setView(null);
        setError(`${result.error.code}: ${result.error.message}`);
      }
    } catch {
      if (captured === context.current && request === generation.current) {
        setView(null);
        setError("自动安排读取失败，不代表没有安排。请刷新。");
      }
    } finally {
      if (captured === context.current && request === generation.current) setLoading(false);
    }
  };

  useEffect(() => {
    setView(null);
    setPreview(null);
    setChange(null);
    setNotice("");
    setWorking(false);
    void reload();
    const unsubscribe = window.runloom.onMessage((message) => {
      if ((message.type === "state" && message.state.kind === "idle") || (message.type === "result" && message.phase !== "primary") || message.type === "task-result-available") void reload();
    });
    return () => {
      generation.current++;
      unsubscribe();
    };
  }, [identity]);

  useEffect(() => {
    if (lastRefresh.current === refreshSequence) return;
    lastRefresh.current = refreshSequence;
    void reload();
  }, [refreshSequence]);

  const act = async (operation: () => Promise<{ ok: boolean; error?: { code: string; message: string } }>, success: string) => {
    if (busy || working || inFlight.current) return;
    inFlight.current = true;
    const captured = context.current;
    setWorking(true);
    setError("");
    setNotice("");
    try {
      const result = await operation();
      if (captured !== context.current) return;
      if (!result.ok) {
        setError(`${result.error?.code ?? "FAILED"}: ${result.error?.message ?? "操作失败"}`);
      } else {
        if (success) setNotice(success);
        setPreview(null);
        setChange(null);
        await reload();
      }
    } catch {
      if (captured === context.current) setError("操作结果未确认，请刷新核对；不会自动重试。");
    } finally {
      inFlight.current = false;
      if (captured === context.current) setWorking(false);
    }
  };

  const create = async () => {
    if (!preview) return;
    const saved = preview;
    await act(async () => {
      const result = await submitCreation(window.localStorage, `${identity}:schedule`, saved.input, (operationId) => window.runloom.scheduleSkill({ ...saved.input, operationId }));
      if (result.ok && context.current === identity) {
        setNotice(`已排期，不代表已经执行。${result.value.service.enabled ? "后台服务已登记，不代表正在运行或已送达通知。" : `后台服务未启用：${result.value.service.message ?? "请检查后台配置"}；到期执行尚无保证。`}`);
      }
      return result;
    }, "");
  };

  const textSkills = view?.diagnostics.skills.filter((skill) => skill.kind === "text" && skill.tools.length === 0) ?? [];
  const scheduled = view?.scheduled.filter((task) => task.arrangement?.kind !== "reminder") ?? [];
  const recurring = view?.recurring.filter((task) => task.arrangement?.kind !== "reminder") ?? [];
  const selected = textSkills.find((skill) => skill.id === draft.skillId);

  return <section className="card" aria-label="其他定时安排">
    <div className="card-head"><span>其他定时安排</span><button className="btn-secondary" disabled={loading || working} onClick={() => void reload()}>刷新安排</button></div>
    <p className="hint">同一份 Skill 可以手动执行、由对话事件触发或按时间执行。排期不会授予工具权限，也不会自动使用对话或长期记忆。</p>
    {loading ? <p role="status">正在读取安排…</p> : null}
    {error ? <FailureAlert text={error} /> : null}
    {notice ? <p role="status">{notice}</p> : null}
    {view ? <>
      <details><summary>已安装 Skill（{view.diagnostics.skills.length}）与对话触发规则（{view.diagnostics.hooks.length}）</summary>
        {view.diagnostics.skills.length === 0 ? <p className="hint">没有登记 Skill。需要在可信运行配置中显式登记包；这里不会扫描或安装工作区脚本。</p> : null}
        {view.diagnostics.skills.map((skill) => <div className="capability-row" key={skill.id}><div><strong>{skill.id}</strong><p>{skill.description}</p><small>{skill.kind === "text" ? "文本 Skill，无工具、不读取记忆" : "记忆整理，沿用现有来源与写入策略"} · 最多 {skill.limits.maxSteps} 步</small><details><summary>固定版本</summary><code>{skill.hash}</code></details></div></div>)}
        {view.diagnostics.hooks.map((rule) => <p key={rule.id}>{rule.enabled === false ? "已停用" : "已启用"} · {rule.event === "thread.ready" ? "打开对话" : "主对话完成"} → {rule.handler.id} <small>（{rule.id}）</small></p>)}
        {view.diagnostics.hooks.length === 0 ? <p className="hint">没有自动触发规则；手动和排期入口仍可使用。</p> : null}
      </details>
      {textSkills.length > 0 ? <form className="work-task-form" onSubmit={(e) => {
        e.preventDefault();
        try {
          setPreview(skillSchedulePreview(view.diagnostics.skills, draft));
          setChange(null);
          setError("");
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : "无法生成预览");
        }
      }}>
        <fieldset disabled={busy || working}>
          <label>执行哪个 Skill<select value={draft.skillId} onChange={(e) => {
            setPreview(null);
            setDraft({ ...draft, skillId: e.target.value });
          }}><option value="">请选择</option>{textSkills.map((skill) => <option value={skill.id} key={skill.id}>{skill.id} — {skill.description}</option>)}</select></label>
          <label>交给它的输入<textarea value={draft.input} onChange={(e) => {
            setPreview(null);
            setDraft({ ...draft, input: e.target.value });
          }} placeholder="例如：用三条提示说明今天的复盘应该怎么写" /></label>
          <label>什么时候<select value={draft.kind} onChange={(e) => {
            setPreview(null);
            setDraft({ ...draft, kind: e.target.value as SkillScheduleDraft["kind"] });
          }}><option value="once">执行一次</option><option value="daily">每天</option><option value="weekly">每周</option></select></label>
          {draft.kind === "once" ? <label>日期<input type="date" value={draft.date} onChange={(e) => {
            setPreview(null);
            setDraft({ ...draft, date: e.target.value });
          }} /></label> : null}
          {draft.kind === "weekly" ? <label>星期<select value={draft.weekday} onChange={(e) => {
            setPreview(null);
            setDraft({ ...draft, weekday: Number(e.target.value) });
          }}>{["一", "二", "三", "四", "五", "六", "日"].map((day, index) => <option key={day} value={index + 1}>星期{day}</option>)}</select></label> : null}
          <label>时间<input type="time" value={draft.time} onChange={(e) => {
            setPreview(null);
            setDraft({ ...draft, time: e.target.value });
          }} /></label>
          <label>固定 UTC 偏移<input value={draft.utcOffset} onChange={(e) => {
            setPreview(null);
            setDraft({ ...draft, utcOffset: e.target.value });
          }} /></label>
          <div className="memory-actions">
            <button disabled={!view.tasksEnabled}>查看排期预览</button>
            <button type="button" className="ghost" disabled={!selected} onClick={() => {
              if (selected) void act(() => window.runloom.runSkill({ id: selected.id, expectedHash: selected.hash, input: draft.input }), "Skill 已启动；结束与失败以执行记录为准，不等于主任务已交付。");
            }}>现在执行一次</button>
          </div>
        </fieldset>
      </form> : <p className="hint">当前没有可排期的无工具文本 Skill。记忆整理由已配置的 Hook 或记忆维护入口执行，不作为后台定时任务。</p>}
      {!view.tasksEnabled ? <p className="hint">任务模块未启用，无法排期；已安装 Skill 和 Hook 的状态仍可查看。</p> : null}
      {preview ? <div className="memory-setup-preview" role="group" aria-label="Skill 排期预览">
        <strong>{humanFacingTitle(selected?.description || preview.input.id, "这项安排")}：{preview.label}</strong>
        <p>{preview.input.input}</p>
        <details className="technical-id"><summary>固定版本</summary><code>{preview.hash}</code></details>
        <p className="hint">只执行这份固定版本。没有工具、Shell、文件写入或记忆注入；后台模型可能产生费用。确认后会尝试登记当前工作区后台服务，关窗口后也可执行；服务或通知权限不可用会明确提示，安排仍保留。</p>
        <div className="memory-actions"><button disabled={busy || working} onClick={() => void create()}>确认排期</button><button className="ghost" disabled={working} onClick={() => setPreview(null)}>取消</button></div>
      </div> : null}
      <h4>已经安排</h4>
      {!scheduled.length && !recurring.length ? <p className="hint">没有待执行安排。已经结束的结果在「提醒」页，不会从这里重放。</p> : null}
      {scheduled.map((task) => {
        const clock = reminderClock();
        return <div className="capability-row" key={task.id}>
          <div><strong>{task.promptPreview}</strong><p>{localWhen(task.runAt, clock)} · {scheduleStatusLabel(task.status, task.runAt, clock.now, task.arrangement?.kind)}</p><small>{automationArrangementLabel(task.arrangement)}</small><details><summary>编号</summary><code>{task.id}</code></details></div>
          {task.status === "pending" && task.error === null ? <button className="ghost" disabled={busy || working} onClick={() => {
            setChange({ id: task.id, kind: "once", action: "cancel" });
            setPreview(null);
          }}>取消安排…</button> : null}
        </div>;
      })}
      {recurring.map((task) => {
        const clock = reminderClock();
        const next = task.nextRunAt ? localWhen(task.nextRunAt, clock) : "无";
        return <div className="capability-row" key={task.id}>
          <div><strong>{task.promptPreview}</strong><p>{scheduleStatusLabel(task.status, task.nextRunAt, clock.now, task.arrangement?.kind)} · 下次 {next}</p><small>{automationArrangementLabel(task.arrangement)}</small><details><summary>编号</summary><code>{task.id}</code></details></div>
          {task.status !== "cancelled" ? <div className="memory-actions">
            <button className="ghost" disabled={busy || working} onClick={() => {
              setChange({ id: task.id, kind: "recurring", action: task.status === "paused" ? "resume" : "pause" });
              setPreview(null);
            }}>{task.status === "paused" ? "恢复…" : "暂停…"}</button>
            <button className="ghost" disabled={busy || working} onClick={() => {
              setChange({ id: task.id, kind: "recurring", action: "cancel" });
              setPreview(null);
            }}>取消系列…</button>
          </div> : null}
        </div>;
      })}
      {view.truncated ? <p className="hint">只显示有界的最近安排；列表不是全部历史。</p> : null}
      {change ? <div className="memory-setup-preview">
        <p>确认{change.action === "pause" ? "暂停" : change.action === "resume" ? "恢复后续排期" : "取消"}这项安排？只变更后续安排，不重放已执行、失败或效果未知的结果，也不撤回已经提交的通知。</p>
        <details className="technical-id"><summary>编号</summary><code>{change.id}</code></details>
        <div className="memory-actions"><button disabled={busy || working} onClick={() => void act(() => window.runloom.changeAutomationSchedule(change), "安排状态已变更；已有结果仍保留。")}>确认变更</button><button className="ghost" disabled={working} onClick={() => setChange(null)}>返回</button></div>
      </div> : null}
      <details><summary>本次进程的 Hook / 手动执行记录（{view.diagnostics.recent.length}）</summary><p className="hint">重启后这里会清空；不是后台任务的持久历史。</p>{view.diagnostics.recent.map((item) => <div className="capability-row" key={item.id}><p>{item.skillId} · {item.source === "hook" ? "事件触发" : "手动执行"} · {automationStatuses[item.status] ?? item.status}{item.message ? `：${item.message}` : ""}</p>{item.runId ? <button className="ghost" onClick={() => onRun(item.runId!)}>查看执行结果</button> : null}</div>)}</details>
    </> : null}
  </section>;
}

export function RssPanel({ enabled, busy, showInbox = true }: { enabled: boolean; busy: boolean; showInbox?: boolean }) {
  const [view, setView] = useState<RssView | null>(null);
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("");
  const [time, setTime] = useState("09:00");
  const [offset, setOffset] = useState("+08:00");
  const [preview, setPreview] = useState<{ action: RssAction; label: string } | null>(null);
  const [workerPreview, setWorkerPreview] = useState<boolean | null>(null);
  const [worker, setWorker] = useState<RssWorkerResponse | null>(null);
  const [inbox, setInbox] = useState<RssInbox | null>(null);
  const [inboxError, setInboxError] = useState("");

  async function reloadInbox() {
    try {
      const result = await window.runloom.getRssInbox();
      if (result.ok) {
        setInbox(result.value);
        setInboxError("");
      } else {
        setInbox(null);
        setInboxError(result.error.message);
      }
    } catch {
      setInbox(null);
      setInboxError("简报读取失败，不代表没有结果。");
    }
  }

  async function reload() {
    try {
      const result = await window.runloom.getRssSubscriptions();
      if (result.ok) {
        setView(result.value);
        setError("");
      } else {
        setView(null);
        setError(result.error.message);
      }
    } catch {
      setView(null);
      setError("资讯订阅读取失败，不代表列表为空。");
    }
  }

  useEffect(() => {
    if (!enabled) return;
    void reload();
    if (showInbox) void reloadInbox();
  }, [enabled, showInbox]);

  async function save() {
    if (!preview || pending || busy) return;
    setPending(true);
    try {
      const result = await window.runloom.updateRssSubscriptions(preview.action);
      setPreview(null);
      if (result.ok) {
        setView(result.value);
        setError("");
        setName("");
        setUrl("");
      } else {
        await reload();
        setError(`${result.error.message}；请重新核对后操作。`);
      }
    } catch {
      setPreview(null);
      setError("修改失败，请刷新核对状态，勿盲目重试。");
    } finally {
      setPending(false);
    }
  }

  if (!enabled) return null;
  const disabled = busy || pending;
  return <section className="card rss-panel">
    <div className="card-head"><span>资讯订阅</span><button className="btn-secondary" disabled={pending} onClick={() => {
      setPreview(null);
      void reload();
    }}>刷新</button></div>
    <p className="hint">公开 RSS／Atom；后台仅抓取这些订阅。每源每次最多展示 5 条，首次在读取的最多 20 条内建立基线。简报不代表核实了文章原文，也不会自动写入记忆。</p>
    {error ? <p role="alert">{error}</p> : null}
    {view ? <>
      <p>{view.scheduleId ? `排期${view.enabled ? "已启用" : "已暂停"}，不代表 worker 正在运行。` : "尚未排期。先添加订阅，再明确启用。"}</p>
      {view.schedule ? <p className="hint">{view.schedule.recurrence.kind === "daily" ? "每天" : `每周 weekday ${view.schedule.recurrence.weekday}`} {view.schedule.recurrence.time} · 固定 UTC{view.schedule.recurrence.utcOffset} · series {view.schedule.status} · 下次 {view.schedule.nextRunAt ?? "无"}</p> : null}
      {view.sources.map((source) => <div className="capability-row" key={source.id}>
        <div><strong>{source.name}</strong><p>{source.url}</p><small>{source.enabled ? "启用" : "停用"} · {source.initialized ? `已记录 ${source.seenCount} 个条目标识` : "等待首次抓取"}</small></div>
        <div>
          <button className="ghost" disabled={disabled} onClick={() => setPreview({ action: { action: "source-enabled", id: source.id, enabled: !source.enabled, expectedRevision: view.revision }, label: `${source.enabled ? "停用" : "启用"} ${source.name}` })}>{source.enabled ? "停用" : "启用"}</button>
          <button className="ghost" disabled={disabled} onClick={() => setPreview({ action: { action: "remove", id: source.id, expectedRevision: view.revision }, label: `删除 ${source.name} 及其去重记录；重新添加会再次建立基线` })}>删除</button>
        </div>
      </div>)}
      <form className="work-task-form" onSubmit={(e) => {
        e.preventDefault();
        setPreview({ action: { action: "add", name, url, expectedRevision: view.revision }, label: `添加并启用订阅 ${name}：${url}` });
      }}>
        <label>来源名称<input value={name} onChange={(e) => setName(e.target.value)} required maxLength={100} disabled={disabled} /></label>
        <label>Feed 地址<input type="url" value={url} onChange={(e) => setUrl(e.target.value)} required maxLength={2048} placeholder="https://…/feed.xml" disabled={disabled} /></label>
        <button className="ghost" disabled={disabled || view.sources.length >= 8}>添加订阅…</button>
      </form>
      {!view.scheduleId ? <form className="work-task-form" onSubmit={(e) => {
        e.preventDefault();
        setPreview({ action: { action: "schedule", expectedRevision: view.revision, recurrence: { kind: "daily", time, utcOffset: offset } }, label: `每天 ${time}（固定 UTC${offset}）抓取启用的订阅；不处理夏令时` });
      }}>
        <label>每天<input type="time" required value={time} onChange={(e) => setTime(e.target.value)} disabled={disabled} /></label>
        <label>固定 UTC 偏移<input value={offset} pattern="[+\-][0-9]{2}:[0-9]{2}" required onChange={(e) => setOffset(e.target.value)} disabled={disabled} /></label>
        <button className="ghost" disabled={disabled || !view.sources.some((s) => s.enabled)}>启用排期…</button>
      </form> : <button className="ghost" disabled={disabled} onClick={() => setPreview({ action: { action: "enabled", enabled: !view.enabled, expectedRevision: view.revision }, label: `${view.enabled ? "暂停" : "恢复"}资讯排期；已经开始的请求或交付无法撤回` })}>{view.enabled ? "暂停排期…" : "恢复排期…"}</button>}
      {preview ? <div className="card"><p>{preview.label}</p><p className="hint">只修改订阅或排期，不会立即抓取，也不会自动启动后台服务。</p><button disabled={disabled} onClick={() => void save()}>确认</button><button className="ghost" disabled={pending} onClick={() => setPreview(null)}>取消</button></div> : null}
    </> : null}
    <details><summary>后台服务与授权</summary>
      <p className="hint">关窗口或退出后继续执行，需要独立 macOS 后台服务。这里不会自动启用；服务会处理当前工作区全部到期任务，但只有已绑定的资讯任务能抓取订阅。</p>
      {worker ? <p role="status">{worker.ok ? `${worker.registered ? "服务已注册" : "服务未注册"} · ${worker.running ? "launchd 报告进程运行中" : "未报告运行 PID"}${worker.registered && !worker.rssEnabled ? "；未确认 RSS 开关，需停用后重新启用" : ""}` : worker.message}</p> : null}
      <button className="ghost" disabled={pending} onClick={() => {
        setPending(true);
        void window.runloom.rssWorkerStatus().then(setWorker).catch(() => setWorker({ ok: false, message: "后台状态查询失败。" })).finally(() => setPending(false));
      }}>查询后台状态</button>
      <button className="ghost" disabled={disabled} onClick={() => setWorkerPreview(true)}>启用后台服务…</button>
      <button className="ghost" disabled={disabled} onClick={() => setWorkerPreview(false)}>停用后台服务…</button>
      {workerPreview !== null ? <div className="card">
        <p>{workerPreview ? "允许独立后台服务抓取已启用订阅，将 feed 快照发送给配置的模型，结果保存在 inbox；开启任务状态通知，但不保证你已看到。" : "停用当前工作区后台服务。这也会停止其他定时任务的后台执行；已有 inbox 结果不会删除。"}</p>
        <button disabled={disabled} onClick={() => {
          setPending(true);
          void window.runloom.setRssWorkerEnabled(workerPreview).then(setWorker).catch(() => setWorker({ ok: false, message: "服务操作失败，请查询状态后再决定。" })).finally(() => {
            setPending(false);
            setWorkerPreview(null);
          });
        }}>确认</button>
        <button className="ghost" disabled={pending} onClick={() => setWorkerPreview(null)}>取消</button>
      </div> : null}
    </details>
    {showInbox ? <>
      <div className="card-head"><span>未确认的资讯结果</span><button className="btn-secondary" disabled={pending} onClick={() => void reloadInbox()}>刷新结果</button></div>
      <p className="hint">已排期 ≠ 已执行 ≠ 已收到通知。completed 只表示 Run 正常结束，不保证内容正确。</p>
      {inboxError ? <p role="alert">{inboxError}</p> : null}
      {inbox?.tasks.length === 0 ? <p>没有未确认的资讯结果。</p> : null}
      {inbox?.tasks.map((task) => <details key={task.id}><summary>{task.status} · {task.finishedAt ?? "结束时间未记录"}</summary>
        <small>任务 ID：{task.id}</small>
        <MessageContent text={task.text} />
        {task.textTruncated ? <p className="hint">显示内容已截断；完整结果保存在任务 inbox。</p> : null}
        <button className="ghost" disabled={disabled} onClick={() => {
          setPending(true);
          void window.runloom.acknowledgeRssResult(task.id).then(async (result) => {
            if (result.ok) await reloadInbox();
            else setInboxError(result.error.message);
          }).catch(() => setInboxError("确认失败，请刷新核对。")).finally(() => setPending(false));
        }}>标为已读</button>
      </details>)}
      {inbox?.truncated ? <p className="hint">只显示最近 5 条未确认结果；标为已读后刷新可看更早记录。</p> : null}
    </> : <p className="hint">资讯结果与提醒、日报统一显示在「刚刚触发」。</p>}
  </section>;
}

export const validPomodoroMinutes = (value: string): boolean => /^\d+$/.test(value) && Number(value) >= 1 && Number(value) <= 180;

export function formatPomodoroRemaining(endsAt: string, now: number): { seconds: number; label: string } {
  const endMs = Date.parse(endsAt);
  if (!Number.isFinite(endMs)) return { seconds: 0, label: "--:--" };
  const seconds = Math.max(0, Math.ceil((endMs - now) / 1000));
  return {
    seconds,
    label: `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`,
  };
}

export function PomodoroCapsule({
  enabled,
  output = "",
  defaultOpen = false,
  initialStatus = null,
}: {
  enabled: boolean;
  busy?: boolean;
  output?: string;
  defaultOpen?: boolean;
  initialStatus?: PomodoroStatus | null;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [minutes, setMinutes] = useState("25");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [status, setStatus] = useState<PomodoroStatus | null>(initialStatus);
  const [notice, setNotice] = useState("");
  const [now, setNow] = useState(Date.now);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inFlight = useRef(false);
  const revision = useRef(0);
  const wasRunning = useRef(initialStatus?.state === "running");

  useEffect(() => {
    if (!enabled || !window.runloom.pomodoro) return;
    let cancelled = false;
    const refresh = async () => {
      if (inFlight.current) return;
      const request = revision.current;
      try {
        const result = await window.runloom.pomodoro!("status");
        if (cancelled || request !== revision.current) return;
        if (wasRunning.current && result.status.state !== "running") setNotice("专注已结束");
        wasRunning.current = result.status.state === "running";
        setStatus(result.status);
        setError(null);
        setNow(Date.now());
      } catch {
        if (!cancelled && request === revision.current) {
          setStatus(null);
          setError("暂时无法读取计时状态，请稍后重试。");
        }
      }
    };
    void refresh();
    const poll = window.setInterval(() => void refresh(), 5000);
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    window.addEventListener("focus", refresh);
    return () => {
      cancelled = true;
      window.clearInterval(poll);
      window.clearInterval(tick);
      window.removeEventListener("focus", refresh);
    };
  }, [enabled, output]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  async function command(action: "start" | "cancel") {
    if (inFlight.current || !enabled) return;
    inFlight.current = true;
    revision.current += 1;
    setPending(true);
    setError(null);
    try {
      if (!window.runloom.pomodoro) throw new Error("请加载当前版本后再使用番茄钟");
      const result = await window.runloom.pomodoro(action, Number(minutes));
      wasRunning.current = result.status.state === "running";
      setStatus(result.status);
      setNow(Date.now());
      setNotice(
        result.outcome === "cancelled"
          ? "已取消计时"
          : result.outcome === "not_running"
            ? "当前没有计时"
            : result.outcome === "already_running"
              ? "正在专注，原计时保持不变"
              : "已开始专注",
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "操作结果未确认，请稍后查看状态。");
      setStatus(null);
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  if (!enabled) return null;
  const running = status?.state === "running";
  const remaining = running ? formatPomodoroRemaining(status.endsAt, now) : { seconds: 0, label: "" };

  return <div className="pomodoro-capsule" ref={rootRef}>
    {running ? (
      <button
        type="button"
        className="pomodoro-capsule-trigger is-running"
        role="timer"
        aria-label="剩余专注时间"
        aria-expanded={open}
        aria-haspopup="dialog"
        title="查看或取消番茄钟"
        onClick={() => setOpen((value) => !value)}
      >
        <Timer size={14} aria-hidden="true" />
        <span>{remaining.label}</span>
      </button>
    ) : (
      <button
        type="button"
        className="personal-circle"
        aria-label="番茄钟"
        title="番茄钟"
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={() => setOpen((value) => !value)}
      >
        <Timer size={18} aria-hidden="true" />
      </button>
    )}
    {open ? <div className="pomodoro-capsule-popover" role="dialog" aria-label="番茄钟">
      <div className="pomodoro-capsule-head">
        <strong>番茄钟</strong>
        <span role="status">{running ? (remaining.seconds > 0 ? "专注中" : "正在确认计时结束…") : notice || (status ? "当前没有计时" : "正在读取…")}</span>
      </div>
      {running ? (
        <div className="pomodoro-capsule-actions">
          <button type="button" className="ghost" disabled={pending} onClick={() => void command("cancel")}>取消计时</button>
        </div>
      ) : (
        <form className="pomodoro-capsule-form" onSubmit={(e) => {
          e.preventDefault();
          if (validPomodoroMinutes(minutes)) void command("start");
        }}>
          <label htmlFor="focus-minutes">专注时长</label>
          <div className="pomodoro-capsule-duration">
            <input
              id="focus-minutes"
              type="number"
              min="1"
              max="180"
              value={minutes}
              disabled={pending}
              onChange={(e) => setMinutes(e.target.value)}
            />
            <span>分钟</span>
          </div>
          <div className="pomodoro-capsule-actions">
            <button type="submit" className="btn-primary" disabled={pending || !status || !validPomodoroMinutes(minutes)}>开始专注</button>
          </div>
        </form>
      )}
      {error ? <p role="alert" className="error pomodoro-capsule-error">{error}</p> : null}
    </div> : null}
  </div>;
}

type DreamOverview = Extract<Awaited<ReturnType<RendererApi["getDreamingOverview"]>>, { ok: true }>["value"];
type DreamReferences = Awaited<ReturnType<RendererApi["getLearnedSkillReferences"]>>;
type DreamChange = Parameters<RendererApi["changeLearnedSkill"]>[0];

function DreamingPanel({ busy, identity, refreshSequence }: { busy: boolean; identity: string; refreshSequence: number }) {
  const [view, setView] = useState<DreamOverview | null>(null);
  const [references, setReferences] = useState<DreamReferences>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [actionError, setActionError] = useState<{ id: string; text: string } | null>(null);
  const [loading, setLoading] = useState(false);
  const [working, setWorking] = useState(false);
  const [restore, setRestore] = useState<DreamChange | null>(null);
  const generation = useRef(0);
  const context = useRef(identity);
  context.current = identity;

  const reload = async () => {
    const request = ++generation.current;
    const captured = context.current;
    setLoading(true);
    try {
      const [result, selected] = await Promise.all([window.runloom.getDreamingOverview(), window.runloom.getLearnedSkillReferences()]);
      if (captured !== context.current || request !== generation.current) return;
      setRestore(null);
      if (result.ok) {
        setView(result.value);
        setReferences(selected);
        setError("");
      } else {
        setView(null);
        setReferences(null);
        setError(`${result.error.code}: ${result.error.message}`);
      }
    } catch {
      if (captured === context.current && request === generation.current) {
        setView(null);
        setReferences(null);
        setError("经验学习记录无法读取，不代表没有经验。请刷新核对。");
      }
    } finally {
      if (captured === context.current && request === generation.current) setLoading(false);
    }
  };

  useEffect(() => {
    setView(null);
    setReferences(null);
    setNotice("");
    setError("");
    setActionError(null);
    setRestore(null);
    setWorking(false);
    void reload();
    const unsubscribe = window.runloom.onMessage((message) => {
      if ((message.type === "state" && message.state.kind === "idle") || message.type === "result" || message.type === "work-task-updated") void reload();
    });
    return () => {
      generation.current += 1;
      unsubscribe();
    };
  }, [identity, refreshSequence]);

  const act = async (id: string, operation: () => Promise<{ ok: boolean; error?: { code: string; message: string } }>, success: string) => {
    if (busy || working) return;
    const captured = context.current;
    setWorking(true);
    setActionError(null);
    setNotice("");
    try {
      const result = await operation();
      if (captured !== context.current) return;
      if (!result.ok) {
        setActionError({ id, text: `${result.error?.code ?? "FAILED"}: ${result.error?.message ?? "操作失败"}` });
      } else {
        await reload();
        if (captured === context.current) setNotice(success);
      }
    } catch {
      if (captured === context.current) setActionError({ id, text: "操作结果未确认，请刷新核对；不会自动重试或覆盖版本。" });
    } finally {
      if (captured === context.current) setWorking(false);
    }
  };

  return <section className="card" aria-label="经验学习">
    <div className="card-head">
      <span>经验学习</span>
      <div className="memory-actions">
        {view?.enabled && view.pendingExperiences >= 2 ? (
          <button
            type="button"
            className="btn-secondary"
            disabled={busy || loading || working}
            onClick={() => void act("dream", () => window.runloom.dream(), "已完成一次经验提炼，请查看下方方法列表。")}
          >立即提炼</button>
        ) : null}
        <button type="button" className="btn-secondary" disabled={loading || working} onClick={() => void reload()}>刷新经验</button>
      </div>
    </div>
    <p className="hint">{view?.enabled ? `空闲时自动从已验收任务中提炼可复用方法（待处理 ${view.pendingExperiences} 条，已处理 ${view.processedExperiences} 条）。` : "新方法提炼已暂停；已有方法通过固定索引按需读取。"}</p>
    {actionError?.id === "dream" ? <FailureAlert text={actionError.text} /> : null}
    {loading ? <p role="status">正在读取经验…</p> : null}
    {error ? <FailureAlert text={error} /> : null}
    {notice ? <p role="status">{notice}</p> : null}
    {view ? <>
      {view.skills.length === 0 ? <p className="hint">还没有学到可复用的方法。</p> : null}
      {view.skills.map((skill) => <details key={skill.id} className="memory-detail memory-technical">
        <summary>{skill.title} · v{skill.revision} · {skill.needsReview ? "来源或依赖变化，暂不选用" : skill.enabled ? "试用中" : "已停用"}</summary>
        <p>{skill.description}</p>
        <pre className="memory-text">{skill.instructions}</pre>
        <div className="memory-actions">
          <button type="button" className={skill.enabled ? "btn-danger" : "btn-secondary"} disabled={busy || working} onClick={() => void act(skill.id, () => window.runloom.changeLearnedSkill({ id: skill.id, expectedRevision: skill.revision, action: skill.enabled ? "disable" : "enable" }), skill.enabled ? "已停用，后续对话不会再选用；已产生的回复不会改写。" : "已启用，后续快照会列入索引；不恢复旧权限。")}>{skill.enabled ? "停用" : "启用"}</button>
        </div>
        {actionError?.id === skill.id ? <FailureAlert text={actionError.text} /> : null}
        <h4>验收来源</h4>
        {skill.sources.map((source) => <p key={`${source.taskId}:${source.taskRevision}:${source.runId}`}>
          <code>{source.taskId}</code> · 任务 v{source.taskRevision} · {source.acceptedAt}<br />
          <small>Thread {source.threadId} · Run {source.runId}<br />验收项 {source.criterionIds.join("、")} · 证据哈希 {source.evidenceHash}</small>
        </p>)}
        <details><summary>版本与依赖</summary>
          <p className="hint">恢复只生成新的方法版本，不重做旧工具，不改写旧回执。依赖记忆变化时，由后端重新核对可用性。</p>
          {skill.versions.map((version) => <div key={version.revision}>
            <p>v{version.revision} · {version.title} · {version.createdAt}</p>
            <pre>{version.instructions}</pre>
            <small>记忆依赖：{JSON.stringify(version.memoryDependencies)}</small>
            {version.revision !== skill.revision ? <button type="button" className="btn-secondary" disabled={busy || working} onClick={() => setRestore({ id: skill.id, expectedRevision: skill.revision, action: "restore", restoreRevision: version.revision })}>恢复此版本…</button> : null}
          </div>)}
        </details>
      </details>)}
      {restore ? <div className="memory-setup-preview">
        <p>将 {restore.id} 的方法恢复为 v{restore.restoreRevision}？后端将核对当前版本与记忆依赖，再保存为一个新版本；旧工具不会重放。</p>
        <div className="actions">
          <button type="button" className="btn-primary" disabled={busy || working} onClick={() => void act(restore.id, () => window.runloom.changeLearnedSkill(restore), "已恢复为新版本；历史版本与来源仍保留。")}>确认恢复</button>
          <button type="button" className="btn-secondary" onClick={() => setRestore(null)}>取消</button>
        </div>
        {actionError?.id === restore.id ? <FailureAlert text={actionError.text} /> : null}
      </div> : null}
      <details><summary>最近一轮选用的方法</summary>
        <p className="hint">这是程序记录的参考清单，不是模型自报。只提供方法，不代表本轮成功，也不恢复工具权限。</p>
        {references ? <><small>消息 {references.messageId} · Run {references.runId}</small>{references.skills.length ? references.skills.map((skill) => <p key={`${skill.id}:${skill.revision}`}>{skill.title} · v{skill.revision} · <code>{skill.id}</code></p>) : <p>这一轮没有选用经验 Skill。</p>}</> : <p>暂无选用记录，不能据此说本轮已使用。</p>}
      </details>
    </> : null}
  </section>;
}

export function recipeUsePrompt(
  recipe: Pick<RecipeEntry, "id">,
  version: Pick<RecipeEntry["versions"][number], "description">,
): string {
  const title = version.description.trim();
  return `请使用已登记的命令配方「${title}」（${recipe.id}）：先核对当前启用版本，再向我发起本次执行确认；如已停用或命令有变请先告诉我，不要自行修改配方或直接替换命令。`;
}

export function SkillsPanel({ busy, identity, refreshSequence, onUseRecipe }: { busy: boolean; identity: string; refreshSequence: number; onUseRecipe: (text: string) => void }) {
  const [overview, setOverview] = useState<AutomationOverview | null>(null);
  const [recipes, setRecipes] = useState<RecipeEntry[] | null>(null);
  const [error, setError] = useState("");
  const [recipeError, setRecipeError] = useState("");
  const [working, setWorking] = useState(false);
  const [input, setInput] = useState("");
  const [outcome, setOutcome] = useState<{ scope: "skill" | "recipe"; text: string; ok: boolean } | null>(null);
  const [change, setChange] = useState<RecipeChange | null>(null);
  const generation = useRef(0);
  const inFlight = useRef(false);
  const context = useRef(identity);
  context.current = identity;

  const reload = async () => {
    const id = ++generation.current;
    setError("");
    setRecipeError("");
    const [skills, commands] = await Promise.allSettled([window.runloom.getAutomationOverview(), window.runloom.listRecipes()]);
    if (id !== generation.current) return;
    if (skills.status === "fulfilled" && skills.value.ok) setOverview(skills.value.value);
    else {
      setOverview(null);
      setError(skills.status === "fulfilled" && !skills.value.ok ? skills.value.error.message : "技能读取失败，请刷新。");
    }
    if (commands.status === "fulfilled" && commands.value.ok) setRecipes(commands.value.value);
    else {
      setRecipes(null);
      setRecipeError(commands.status === "fulfilled" && !commands.value.ok ? commands.value.error.message : "命令配方读取失败，请刷新。");
    }
  };

  useEffect(() => {
    setChange(null);
    setOutcome(null);
    setWorking(false);
    inFlight.current = false;
    void reload();
    const unsubscribe = window.runloom.onMessage((message) => {
      if ((message.type === "state" && message.state.kind === "idle") || message.type === "result") void reload();
    });
    return () => {
      generation.current += 1;
      unsubscribe();
    };
  }, [identity, refreshSequence]);

  const act = async (scope: "skill" | "recipe", operation: () => Promise<{ ok: boolean; error?: { message: string } }>, success: string) => {
    if (busy || inFlight.current) return;
    const captured = context.current;
    inFlight.current = true;
    setWorking(true);
    setOutcome(null);
    try {
      const result = await operation();
      if (captured !== context.current) return;
      setOutcome({ scope, ok: result.ok, text: result.ok ? success : result.error?.message ?? "未启动，请核对状态。" });
      setChange(null);
      await reload();
    } catch {
      if (captured !== context.current) return;
      setOutcome({ scope, ok: false, text: "操作结果未确认。请刷新核对，不会自动重试。" });
      setChange(null);
      await reload();
    } finally {
      if (captured === context.current) {
        inFlight.current = false;
        setWorking(false);
      }
    }
  };

  const outcomeFor = (scope: "skill" | "recipe") => outcome?.scope !== scope ? null : outcome.ok ? <p role="status">{outcome.text}</p> : <FailureAlert text={outcome.text} />;
  const skills = overview?.diagnostics.skills.filter((skill) => skill.kind === "text") ?? [];

  return <div className="skills-page">
    <section className="card" aria-label="文本技能">
      <div className="card-head"><span>文本技能</span><button type="button" className="btn-secondary" disabled={working} onClick={() => void reload()}>刷新技能</button></div>
      <p className="hint">复用运行配置加载的文字处理方法（不含工具或系统权限）。</p>
      {error ? <p className="error" role="alert">{error}</p> : overview && !skills.length ? <p className="hint">当前未加载文本技能。添加可信 Skill 配置并重新加载后会显示在这里。</p> : null}
      {skills.length ? <label>交给技能的内容<textarea aria-label="技能输入" value={input} onChange={(e) => setInput(e.target.value)} disabled={working || busy} /></label> : null}
      {skills.map((skill) => <div className="capability-row" key={skill.id}>
        <div>
          <strong>{skill.description || skill.id}</strong>
          <p className="hint">文本技能 · 已加载 · 无工具</p>
          <details className="capability-technical"><summary>来源与版本</summary><p>来源：运行配置登记的 Skill · {skill.id}</p><code>{skill.hash}</code></details>
        </div>
        <button type="button" className="btn-secondary" disabled={busy || working || !input.trim()} onClick={() => void act("skill", () => window.runloom.runSkill({ id: skill.id, expectedHash: skill.hash, input }), "技能已启动；请在对话中查看实际结果。")}>执行</button>
      </div>)}
      {outcomeFor("skill")}
    </section>
    <section className="card" aria-label="命令配方">
      <div className="card-head"><span>命令配方</span><button type="button" className="btn-secondary" disabled={working} onClick={() => void reload()}>刷新配方</button></div>
      <p className="hint">复用实测成功后登记的命令模板，每次执行仍需批准。</p>
      {recipeError ? <p className="error" role="status">{recipeError}</p> : recipes && !recipes.length ? <p className="hint">还没有命令配方。在对话中完成一个具体任务并测试成功后，可以要求登记以便下次复用。</p> : null}
      {recipes?.map((recipe) => {
        const version = recipe.versions.find((item) => item.hash === recipe.activeHash)!;
        return <div className="recipe-entry" key={recipe.id}>
          <strong>{version.description}</strong>
          <p className="hint">命令配方 · {recipe.enabled ? "可用" : "已停用"}</p>
          <div className="memory-actions">
            <button type="button" className="btn-secondary" disabled={busy || working || !recipe.enabled} onClick={() => onUseRecipe(recipeUsePrompt(recipe, version))}>在新对话中使用</button>
            <button type="button" className={recipe.enabled ? "btn-danger" : "btn-secondary"} disabled={busy || working} onClick={() => setChange({ id: recipe.id, expectedRevision: recipe.revision, action: recipe.enabled ? "disable" : "enable" })}>{recipe.enabled ? "停用…" : "启用…"}</button>
          </div>
          <details className="capability-technical"><summary>命令、来源与历史版本</summary>
            <p className="hint">版本固定命令文本，引用的脚本与依赖可能随工作区变化。</p>
            <p>编号：{recipe.id} · revision {recipe.revision}</p>
            <pre>{version.command}</pre>
            <p>工作目录：{version.cwd}</p>
            <code>{version.hash}</code>
            <p className="hint">来源：实际成功的 Shell 回执 {version.tested.toolCallId}</p>
            {recipe.versions.filter((item) => item.hash !== recipe.activeHash).map((item) => <div key={item.hash}>
              <p>{item.description}</p><pre>{item.command}</pre><p>工作目录：{item.cwd}</p><code>{item.hash}</code>
              <button type="button" className="btn-secondary" disabled={busy || working} onClick={() => setChange({ id: recipe.id, expectedRevision: recipe.revision, action: "rollback", hash: item.hash })}>切换到此版本…</button>
            </div>)}
          </details>
        </div>;
      })}
      {change ? <div className="memory-setup-preview">
        <strong>{change.action === "disable" ? "停用" : change.action === "enable" ? "启用" : "回退"}配方 {change.id}？</strong>
        <p className="hint">只修改配方登记状态，不执行命令、不恢复权限。提交时重新核对版本。</p>
        {change.hash ? <code>{change.hash}</code> : null}
        <div className="actions">
          <button type="button" className="btn-primary" disabled={busy || working} onClick={() => void act("recipe", () => window.runloom.changeRecipe(change), "配方状态已保存。")}>确认变更</button>
          <button type="button" className="btn-secondary" disabled={working} onClick={() => setChange(null)}>取消</button>
        </div>
      </div> : null}
      {outcomeFor("recipe")}
    </section>
    <DreamingPanel busy={busy} identity={identity} refreshSequence={refreshSequence} />
  </div>;
}
