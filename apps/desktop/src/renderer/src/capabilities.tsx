import type { AppInfo } from "../../shared/ui-contract.js";
import { useState } from "react";
import { memoryAutomationLabel } from "./memory-copy.js";

const labels: Record<string, [string, string]> = {
  pomodoro: ["番茄钟", "开始、查看和取消专注计时。"],
  "read-file": ["工作区文件", "读取、创建和编辑已授权目录内的文件。"],
  memory: ["长期记忆", "记住你的偏好与事实，在之后的对话中按需引用。"],
  checkpoint: ["项目快照", "保存工作意图，通过 /resume 核对 Git 现状。"],
  task: ["定时任务", "创建提醒与定期安排，由后台服务处理到期事项。"],
  todoist: ["Todoist", "查询外部待办任务。"],
  terminal: ["本地终端控制", "连接本机 CLI 与固定 Herdr 终端会话，按任务范围授权操作。"],
  shell: ["命令执行", "运行工作区命令，展示实时进度与执行回执。"],
  web: ["网页与信息来源", "获取公开网页正文，可配合搜索与 RSS 使用。"],
  computer: ["本机应用控制", "控制已配置允许的桌面应用界面。"],
};

const moduleName = (id: string) => labels[id]?.[0] ?? "这项能力";

/** The capability switches that belong to one settings page, with their own feedback. */
export function CapabilitiesPanel({ info, modules, busy = false, initialError = null }: { info: AppInfo; modules: NonNullable<AppInfo["modules"]> | undefined; busy?: boolean; initialError?: string | null }) {
  const unavailable = info.runtimeRecovery !== undefined;
  const [selection, setSelection] = useState<{ id: string; enabled: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(initialError ? `未应用：${initialError}` : null);
  const apply = async () => {
    if (!selection || busy || unavailable || saving || !window.runloom.setModuleEnabled) return;
    setSaving(true); setError(null);
    try {
      await window.runloom.setModuleEnabled({ ...selection, expectedEnabled: !selection.enabled });
    } catch (cause) { setError(`未应用：${cause instanceof Error ? cause.message : String(cause)}`); }
    finally { setSaving(false); }
  };
  return <section className="capability-page" aria-label="能力开关">
    {busy ? <p className="hint" role="status">当前正在处理，结束后才能更改能力。</p> : null}
    {unavailable ? <p className="error" role="status">连接未恢复。以下是上次连接的配置，不能当作当前生效状态；重新连接后再更改能力。</p> : null}
    {error ? <p className="error" role="alert">{error}</p> : null}
    {selection ? <div className="capability-confirm" role="group" aria-label="确认能力变更">
      <strong>{selection.enabled ? "开启" : "关闭"}{moduleName(selection.id)}？</strong>
      {selection.id !== "pomodoro" ? <p className="hint">空闲时重新加载助手能力。番茄钟和已有后台安排继续，当前对话和未发送草稿保留。</p> : null}
      <p>{selection.id === "task" ? "只更改助手创建和查询安排的能力；已保存的安排和后台服务继续运行。暂停安排请到任务页的定时安排中操作。"
        : selection.id === "memory" ? "关闭后不再引用记忆或整理记忆，已保存的记忆和候选不会删除。重新开启沿用原来的写入策略。"
        : selection.id === "pomodoro" ? (selection.enabled ? "重新开启计时能力，不恢复之前已经结束的计时。" : "关闭并结束当前计时；重新开启不会恢复原计时。")
        : selection.id === "todoist" && selection.enabled ? "开启前需在可信环境文件中设置 TODOIST_API_TOKEN；应用不会替你创建凭据，下一次对话将使用新的能力配置。"
        : selection.id === "computer" && selection.enabled ? "开启能力不会自动安装驱动、增添允许应用或申请 macOS 系统权限；实际操作仍按当前授权确认。"
        : "下一次对话将使用新的能力配置。开启能力不等于免确认执行，已保存的数据保留，操作按当前授权执行。"}</p>
      <div className="actions">
        <button type="button" className="btn-primary" disabled={busy || unavailable || saving} onClick={() => void apply()}>{saving ? "正在应用…" : "保存并应用"}</button>
        <button type="button" className="btn-secondary" disabled={saving} onClick={() => { setSelection(null); setError(null); }}>取消</button>
      </div>
    </div> : null}
    <div className="capability-list">{modules === undefined ? <p>未收到模块配置，请重新连接。</p> : modules.length === 0 ? <p>这一页没有可开关的能力。</p> : modules.map(module => {
      const [name, description] = labels[module.id] ?? ["这项能力", "当前配置里的一项能力。"];
      const switchDisabled = busy || unavailable || saving || !info.configPath || typeof window === "undefined" || !window.runloom.setModuleEnabled;
      return <div className="capability-row" key={module.id}>
        <div><strong>{name}</strong><p>{description}</p>
          {module.id === "memory" ? <small>{memoryAutomationLabel(info.memory)}</small> : null}
          {module.id === "web" && module.enabled ? <small>搜索：{info.moduleOptions?.webSearch ? "已开启" : "未开启"} · RSS：{info.moduleOptions?.webFeed ? "已开启" : "未开启"}</small> : null}
          {module.id === "task" ? <small>关窗后执行需在上方「后台提醒」单独启用。</small> : null}
          {module.id === "todoist" && !module.enabled ? <small>需先在可信环境文件中配置 TODOIST_API_TOKEN。</small> : null}
          {module.id === "computer" ? <small>已配置允许应用 {info.computer.allowedBundleIds.length} 个 · 需配合上方驱动连接与 macOS 权限使用</small> : null}
          <details className="capability-technical"><summary>技术详情</summary>
            <p><code>{module.id}</code></p>
            {info.capabilities ? <p>当前注册：{info.capabilities.modules.find(item => item.id === module.id)?.registeredTools.join("、") || "未注册对话工具"}</p> : null}
            {module.id === "terminal" ? <p>本机 CLI 在当前任务内按工作目录批准一次后沿用。固定 Herdr 目标的 get/read/wait 免逐条确认；同一目标的 prompt/input/stop 批准一次后沿用，直到身份变化或任务结束。</p> : null}
            {module.id === "computer" ? <p>驱动连接和系统权限尚未实际检查；不会自动启动驱动、申请权限或读取其他应用。</p> : null}
            {module.id === "shell" && info.capabilities ? <p>{info.capabilities.shell.warning} 命令配方可通过 /recipes 查看，执行仍需本次批准。</p> : null}
          </details>
        </div>
        <div className="capability-control">
          <span className={`capability-status${module.enabled ? " enabled" : ""}`}>{module.enabled ? "已开启" : "已关闭"}</span>
          <button
            type="button"
            role="switch"
            aria-checked={module.enabled}
            aria-label={`${module.enabled ? "关闭" : "开启"}${name}`}
            className={`capability-switch${module.enabled ? " is-on" : ""}`}
            disabled={switchDisabled}
            onClick={() => { setSelection({ id: module.id, enabled: !module.enabled }); setError(null); }}
          >
            <span className="capability-switch-thumb" aria-hidden="true" />
          </button>
        </div>
      </div>;
    })}</div>
  </section>;
}
