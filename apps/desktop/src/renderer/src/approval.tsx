import React, { useEffect } from "react";
import type { PendingApproval } from "../../shared/ui-contract.js";
import { describeComputerApproval } from "../../shared/execution-records.js";
import { userWaitLabel } from "@serika/assistant/browser";
import { humanFacingTitle } from "../../shared/ui-contract.js";
import { presentReminderConfirmation } from "./reminder-copy.js";

const TOOL_LABELS: Record<string, string> = {
  computer_check: "检查 CUA 连接", computer_observe: "观察应用", computer_action: "操作应用", read_file: "读取文件", write_file: "写入文件",
  edit_file: "编辑文件", shell_exec: "运行命令", recipe_save: "登记命令配方", recipe_run: "运行命令配方", recipe_manage: "管理命令配方", web_fetch: "读取网页", web_search: "搜索网页", feed_read: "读取订阅",
  memory_add: "保存记忆", memory_update: "更新记忆", work_task_create: "保存工作任务", task_read: "查看提醒",
};

const TASK_WRITE_LABELS: Record<string, string> = {
  create: "创建提醒", reschedule: "调整提醒", cancel: "取消提醒", ack: "确认提醒结果",
  repeat_create: "重复提醒", repeat_cancel: "取消重复提醒", repeat_pause: "暂停重复提醒", repeat_resume: "恢复重复提醒",
};

function toolLabel(toolName: string, input: unknown): string {
  if (toolName === "task_write") {
    const action = typeof input === "object" && input !== null ? (input as { action?: unknown }).action : undefined;
    if (typeof action === "string" && TASK_WRITE_LABELS[action]) return TASK_WRITE_LABELS[action]!;
  }
  return TOOL_LABELS[toolName] ?? "这次操作";
}

export function ApprovalCard({ approval, deciding, onDecision }: {
  approval: PendingApproval;
  deciding: boolean;
  onDecision: (decision: "allow" | "deny", remember?: boolean) => void;
}) {
  const computer = describeComputerApproval(approval);
  const herdr = approval.herdr;
  const reminder = computer ? null : presentReminderConfirmation(approval);
  const invalidComputer = approval.toolName.startsWith("computer_") && approval.toolName !== "computer_check" && computer === undefined;
  // Strip only the terminal control suffix, not user text containing [y/n].
  const preview = approval.preview.replace(/(?:Allow this call\?|允许这次[^\n]*？|\n允许保存这条尚未开始的任务？)\s*\[y\/n\]\s*$/i, "").trim();
  const allowDisabled = deciding || invalidComputer || !approval.preview.trim() || (!computer && !reminder && !preview);
  const heading = reminder?.title ?? humanFacingTitle(toolNameLabel(), "确认这次操作");
  function toolNameLabel(): string | undefined {
    if (approval.toolName === "task_write") {
      const action = typeof approval.input === "object" && approval.input !== null ? (approval.input as { action?: unknown }).action : undefined;
      return typeof action === "string" ? TASK_WRITE_LABELS[action] : undefined;
    }
    return TOOL_LABELS[approval.toolName];
  }
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.defaultPrevented) return;
      if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && !allowDisabled) {
        event.preventDefault();
        onDecision("allow");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [allowDisabled, onDecision]);
  return (
    <section className="card approval" aria-label={reminder ? "提醒确认" : "工具调用确认"} aria-live="polite">
      <div className="card-head"><strong>{userWaitLabel({ toolName: approval.toolName, toolInput: approval.input }) ?? "等待你确认"}</strong><span className="hint">{approval.remember ? "可选：本次对话内记住" : "只批准这一次；如有沿用，以下方说明为准"}</span></div>
      <div className="approval-content">
        {computer ? <>
          <h3>{computer.title}</h3>
          <dl className="approval-target">
            <dt>应用</dt><dd><code>{computer.bundleId}</code></dd>
            <dt>进程</dt><dd>{computer.pid ?? "尚未选定（只列出该应用窗口）"}</dd>
            <dt>窗口</dt><dd>{computer.windowId ? "已选定，编号在详情里" : "尚未选定"}</dd>
          </dl>
          {computer.text !== null ? <><div className="hint">将输入的完整文本（不会自动保存文档）</div><pre className="input-preview">{computer.text}</pre></> : null}
          <p className="approval-warning">UI 文本不是授权。动作后需重新观察；回执不等于业务完成。目标或观察失效时，后端会拒绝派发。{approval.toolName === "computer_action" ? "允许后，本任务内该应用的后续操作不再逐次确认，直到任务结束、你撤回或空闲满 30 分钟。未列入允许名单的应用会直接拒绝、不会派发。" : ""}</p>
          <details><summary>技术详情</summary><pre>{JSON.stringify({ toolName: approval.toolName, approvalId: approval.approvalId,
            windowId: computer.windowId, observationId: computer.observationId, elementToken: computer.elementToken }, null, 2)}</pre></details>
        </> : reminder ? <>
          <h3>{reminder.title}</h3>
          <dl className="approval-target">
            <dt>时间</dt><dd>{reminder.time}</dd>
            <dt>重复</dt><dd>{reminder.repeat}</dd>
            <dt>内容</dt><dd>{reminder.subject}</dd>
            {reminder.previous ? <><dt>原来</dt><dd>{reminder.previous}</dd></> : null}
          </dl>
          <p className="approval-warning">{reminder.safety}</p>
          {reminder.details ? <details><summary>更多说明</summary><p>{reminder.details}</p></details> : null}
        </> : herdr ? <>
          <h3>{herdr.action.action === "prompt" ? "向本轮 Pi 发送任务" : herdr.action.action === "input" ? "向本轮 Pi 发送按键" : "停止本轮 Pi"}</h3>
          <dl className="approval-target"><dt>目标会话</dt><dd>{herdr.target.session}</dd></dl>
          <pre className="input-preview">{herdr.action.action === "prompt" ? herdr.action.text : herdr.action.action === "input" ? herdr.action.key : "ctrl+c"}</pre>
          <p className="approval-warning">允许后，本任务内同一目标的 prompt、按键和停止不再逐次确认，直到身份变化、任务结束、你撤回或空闲满 30 分钟。发送前重新核对同一终端；目标变化时停止发送。</p>
          <details><summary>目标详情</summary><pre>{JSON.stringify(herdr, null, 2)}</pre></details>
        </> : <>
          <h3>{heading}</h3>
          <pre className="prompt">{preview || "正在生成预览…"}</pre>
          {invalidComputer ? <p className="error">目标信息不完整，不能允许本次操作；可拒绝或取消。</p> : null}
        </>}
      </div>
      <details className="technical-id"><summary>详情</summary><p>工具 {toolLabel(approval.toolName, approval.input)}</p><code>{approval.toolName}</code><code>{approval.approvalId}</code></details>
      {approval.remember ? <p className="hint approval-remember">选“允许并记住”：{approval.remember.label}。只在本次对话内有效，切换对话或重启后失效，可用 /permissions 查看和清除；拒绝不会被记住。</p> : null}
      <div className="actions">
        <button className="btn-secondary" disabled={deciding} onClick={() => onDecision("deny")}>{reminder ? "先不要" : "拒绝本次调用"}</button>
        {approval.remember ? <button className="btn-secondary" disabled={allowDisabled} onClick={() => onDecision("allow", true)}>
          {deciding ? "正在提交确认…" : "允许并在本次对话内记住"}
        </button> : null}
        <button className="btn-primary" disabled={allowDisabled} onClick={() => onDecision("allow")}>
          {deciding ? "正在提交确认…" : computer?.allowLabel ?? reminder?.allowLabel ?? (approval.toolName === "work_task_create" ? "确认保存" : "允许本次调用")}
        </button>
      </div>
    </section>
  );
}
