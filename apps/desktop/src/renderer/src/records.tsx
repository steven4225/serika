import type { ModelCallRecord, ModelPurpose, ModelUsagePage } from "@serika/assistant";
import { estimatedModelCost, MODEL_PURPOSE_LABELS } from "@serika/assistant/browser";
import type { TokenUsage } from "@serika/core";
import React, { useEffect, useRef } from "react";
import { EXECUTION_RECORDS_UNAVAILABLE, formatRecordTime, runPhaseLabel, runStatusLabel, runSummary, toolNote, toolStatusLabel, toolTone } from "../../shared/execution-records.js";
import type { ExecutionRunRecord, ExecutionToolRecord } from "../../shared/ui-contract.js";
import { SteerStatus } from "./personal/conversation.js";

export type RecordsState =
  | { status: "loading" }
  | { status: "unavailable"; message: string }
  | { status: "ready"; runs: ExecutionRunRecord[]; modelUsage?: ModelUsagePage };

export type RecordDetailState =
  | { status: "idle" }
  | { status: "loading"; runId: string }
  | { status: "unavailable"; runId: string; message: string }
  | { status: "missing"; runId: string }
  | { status: "ready"; run: ExecutionRunRecord };

interface TimelineNode {
  id: string; at: string; label: string; status: string;
  tone: "ok" | "fail" | "warn" | "muted" | "unknown";
  detail?: string; duration?: string; tool?: ExecutionToolRecord;
}

export function durationLabel(start: string, end: string | null): string {
  if (end === null) return "未记录结束时间";
  const ms = Date.parse(end) - Date.parse(start);
  if (!Number.isFinite(ms) || ms < 0) return "耗时不可用";
  return ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} 秒` : `${(ms / 60_000).toFixed(1)} 分钟`;
}

export function usageLabel(usage?: TokenUsage): string {
  return `输入 ${usage?.inputTokens ?? "未报告"} / 输出 ${usage?.outputTokens ?? "未报告"} / 总计 ${usage?.totalTokens ?? "未报告"} tokens`;
}

const COMPLETION_REASONS: Record<string, string> = {
  delivered: "程序验收通过", needs_confirmation: "需要确认", needs_information: "缺少信息",
  budget_exhausted: "预算耗尽", needs_review: "效果待核对",
};

export function runTimeline(run: ExecutionRunRecord): TimelineNode[] {
  const nodes: TimelineNode[] = [{ id: "start", at: run.startedAt, label: "开始处理", status: "Run 已创建", tone: "muted" }];
  for (const event of run.trace?.events ?? []) {
    if (event.type === "step.completed") continue;
    const node: TimelineNode = { id: `event-${event.sequence}`, at: event.occurredAt, label: "", status: "", tone: "muted" };
    switch (event.type) {
      case "step.started": {
        const completed = run.trace?.events.find((e) => e.type === "step.completed" && e.stepNumber === event.stepNumber && e.sequence > event.sequence);
        node.label = `模型步骤 ${event.stepNumber}`;
        node.status = completed ? "已返回" : run.status === "running" ? "处理中" : "结束未记录";
        node.tone = completed ? "ok" : run.status === "running" ? "warn" : "unknown";
        if (completed) node.duration = durationLabel(event.occurredAt, completed.occurredAt);
        node.detail = completed
          ? `${usageLabel(completed.usage)}\n结束类型：${completed.finishReason}\n耗时包含本步骤准备及模型重试，不包含后续工具执行。`
          : "没有本步骤的返回记录，不能推断模型已完成。";
        break;
      }
      case "model.retry.scheduled":
        node.label = `模型步骤 ${event.stepNumber} 等待重试`;
        node.status = `计划第 ${event.nextAttempt}/${event.maxAttempts} 次请求`;
        node.tone = "warn";
        node.detail = `${event.errorCode} · 等待 ${event.delayMs} ms；计划不证明下一次请求已发出。不重试工具。`;
        break;
      case "tool.call.approval_required": {
        const tool = run.tools.find((t) => t.toolCallId === event.toolCallId);
        node.label = `工具确认${tool ? `：${tool.toolName}` : ""}`;
        node.status = tool?.startedAt ? "已进入执行" : tool?.status === "requested" && run.status === "running" ? "等待确认" : "未派发";
        node.tone = node.status === "等待确认" ? "warn" : "muted";
        if (tool?.startedAt) node.duration = durationLabel(event.occurredAt, tool.startedAt);
        node.detail = "只授权本次调用；批准或拒绝仍在对话确认卡操作。";
        break;
      }
      case "run.completion.checked":
        node.label = "任务完成检查";
        node.status = event.decision === "continue" ? "继续补齐证据" : COMPLETION_REASONS[event.reason ?? ""] ?? "停止本轮";
        node.tone = event.decision === "continue" ? "warn" : "muted";
        node.detail = `纠正 ${event.corrections} 次。程序条件与人工质量审核分开；此记录不授予工具权限。`;
        break;
    }
    nodes.push(node);
  }
  for (const tool of run.tools) {
    if (tool.approvalRequestedAt && !run.trace?.events.some((e) => e.type === "tool.call.approval_required" && e.toolCallId === tool.toolCallId)) {
      nodes.push({
        id: `approval-${tool.toolCallId}`, at: tool.approvalRequestedAt, label: `工具确认：${tool.toolName}`,
        status: tool.startedAt ? "已进入执行" : tool.status === "requested" && run.status === "running" ? "等待确认" : "未派发",
        tone: tool.status === "requested" && run.status === "running" ? "warn" : "muted",
        detail: "只授权本次调用；批准或拒绝仍在对话确认卡操作。",
        ...(tool.startedAt ? { duration: durationLabel(tool.approvalRequestedAt, tool.startedAt) } : {}),
      });
    }
    const tone = toolTone(tool);
    const status = tool.status === "completed" && tone === "fail" ? "返回失败结果"
      : tool.status === "completed" && tone === "unknown" ? "效果待核对"
      : toolStatusLabel(tool.status);
    nodes.push({
      id: `tool-${tool.toolCallId}`, at: tool.startedAt ?? tool.finishedAt ?? tool.requestedAt,
      label: tool.toolName, status, tone, tool, detail: toolNote(tool),
      ...(tool.startedAt && tool.finishedAt ? { duration: durationLabel(tool.startedAt, tool.finishedAt) } : {}),
    });
  }
  nodes.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  if (run.status !== "running") {
    nodes.push({
      id: "end", at: run.finishedAt ?? run.startedAt,
      label: run.status === "interrupted" ? "发现进程中断" : "本轮结束",
      status: runStatusLabel(run.status),
      tone: run.status === "completed" ? "muted" : run.status === "interrupted" ? "unknown" : "fail",
      detail: run.completion
        ? `${COMPLETION_REASONS[run.completion.reason]} · 纠正 ${run.completion.corrections} 次；任务是否完成以工作任务验收为准。`
        : "Run 结束不等于任务验收通过。",
    });
  }
  return nodes;
}

const formatTokenCount = (value: number | undefined) => value === undefined ? "未知" : value.toLocaleString("zh-CN");
const CALL_STATUS_LABELS: Record<ModelCallRecord["status"], string> = {
  pending: "等待结果", returned: "供应商已返回", failed: "调用失败",
  cancelled: "已取消 · 最终用量未知", unknown: "结果未知", not_dispatched: "派发前取消 · 未调用供应商",
};

export function costLabel(call: ModelCallRecord): string {
  const cost = estimatedModelCost(call);
  return cost === undefined
    ? (call.price ? "费用未知（用量或缓存单价未完整报告）" : "费用未知（未配置价格）")
    : `估算 ${call.price!.currency} ${cost.toFixed(6)}（估算≠账单）`;
}

export function ModelUsagePanel({ page, runId }: { page?: ModelUsagePage | undefined; runId?: string }) {
  const calls = page?.calls.filter((call) => runId === undefined || call.runId === runId) ?? [];
  return <section className="model-usage" aria-label="模型用量分项">
    <h3>模型用量 · {runId ? "本次 Run" : "当前对话"}</h3>
    <p className="hint">按供应商调用尝试记录，重试分别计；旧摘要复用、本地改写缓存不产生调用。不包含启用前的历史或独立后台 worker。未知不等于 0，估算≠账单。</p>
    {page === undefined ? <p className="muted">旧版本未记录分项用量。</p> : calls.length === 0 ? <p className="muted">尚无模型调用记录。</p> : null}
    {(Object.keys(MODEL_PURPOSE_LABELS) as ModelPurpose[]).map((purpose) => {
      const group = calls.filter((call) => call.purpose === purpose);
      if (group.length === 0) return null;
      return <details className="model-usage-group" key={purpose}>
        <summary>
          {MODEL_PURPOSE_LABELS[purpose]} · {group.filter((call) => call.status !== "not_dispatched").length} 次调用尝试
          {group.some((call) => call.status === "not_dispatched") ? "（另有派发前取消，不计调用）" : ""}
        </summary>
        {group.map((call) => <article className="model-usage-call" key={call.id}>
          <div>{CALL_STATUS_LABELS[call.status]} · {call.provider} / {call.modelId}</div>
          <time dateTime={call.startedAt} className="hint">{formatRecordTime(call.startedAt)}</time>
          <div>输入 {formatTokenCount(call.usage.inputTokens)} / 输出 {formatTokenCount(call.usage.outputTokens)} / 总计 {formatTokenCount(call.usage.totalTokens)} tokens</div>
          <div>缓存读取 {formatTokenCount(call.usage.cacheReadTokens)} / 缓存写入 {formatTokenCount(call.usage.cacheWriteTokens)} tokens</div>
          <div>{costLabel(call)}</div>
        </article>)}
      </details>;
    })}
    {page && page.droppedCount > 0 ? <p className="hint">共享日志已有 {page.droppedCount} 条较早调用未保留；这里只展示近期记录，不是完整账单。</p> : null}
  </section>;
}

function ToolReceipt({ tool }: { tool: ExecutionToolRecord }) {
  return <div className={`record-tool tone-${toolTone(tool)}`}>
    <div className="record-tool-head"><code>{tool.toolName}</code><span className="tool-status">{toolStatusLabel(tool.status)}</span></div>
    <div className="record-tool-note">{toolNote(tool)}</div>
    <div className="hint">调用参数{tool.inputTruncated ? "（已截断）" : ""}</div>
    <pre className="record-preview">{tool.inputPreview}{tool.inputTruncated ? "…" : ""}</pre>
    {tool.resultPreview !== null && tool.status === "completed" ? <pre className="record-preview">{tool.resultPreview}{tool.resultTruncated ? "…" : ""}</pre> : null}
    {tool.errorPreview !== null ? <pre className="record-preview">{tool.errorPreview}</pre> : null}
    <div className="hint">
      {formatRecordTime(tool.requestedAt)}
      {tool.startedAt ? ` · started ${formatRecordTime(tool.startedAt)}` : ""}
      {tool.finishedAt ? ` · finished ${formatRecordTime(tool.finishedAt)}` : ""}
    </div>
  </div>;
}

export function RunTimeline({ run, focusTool, usageRecorded }: { run: ExecutionRunRecord; focusTool?: string | null | undefined; usageRecorded?: boolean }) {
  const focus = useRef<HTMLDetailsElement | null>(null);
  useEffect(() => {
    if (!focusTool || !focus.current) return;
    focus.current.open = true;
    focus.current.scrollIntoView({ block: "center" });
    focus.current.focus({ preventScroll: true });
  }, [focusTool, run.runId]);
  return <div className="run-trace">
    <div className="trace-overview">
      <span>{run.status === "interrupted" ? "中断时间为发现时间，不是实际停止时间" : run.status === "running" ? "正在处理 · 随执行更新" : `本轮用时 ${durationLabel(run.startedAt, run.finishedAt)}（含等待确认）`}</span>
      <span>{usageRecorded ? "已完成步骤用量（不含失败尝试）：" : ""}{usageLabel(run.trace?.usage)} · {usageRecorded ? "调用与费用详见模型用量分项" : "费用未记录"}</span>
    </div>
    {!run.trace ? <p className="trace-coverage">旧记录未记录模型步骤与确认过程；以下只展示已有回执。</p> : null}
    {run.trace?.truncated || run.trace?.incomplete ? <p className="trace-coverage">
      {run.trace.truncated ? "追踪达到保留上限，部分节点未保留。" : ""}
      {run.trace.incomplete ? "部分追踪记录保存失败。" : ""}
      {" 工具回执独立核对，不补造缺失步骤。"}
    </p> : null}
    <ol className="trace-timeline" aria-label="本轮执行时间线">
      {runTimeline(run).map((node) => <li className={`trace-node tone-${node.tone}${node.tool?.toolCallId === focusTool ? " focused" : ""}`} key={node.id}>
        <details ref={node.tool?.toolCallId === focusTool ? focus : undefined} tabIndex={-1}>
          <summary>
            <span className="trace-marker" aria-hidden="true" />
            <span className="trace-name">{node.label}</span>
            <span className="trace-status">{node.status}</span>
            {node.duration ? <span className="trace-duration">{node.duration}</span> : null}
          </summary>
          <div className="trace-body">
            <time dateTime={node.at}>{formatRecordTime(node.at)}</time>
            {node.tool ? <ToolReceipt tool={node.tool} /> : <p>{node.detail ?? "开始本轮处理；未恢复任何旧工具授权。"}</p>}
          </div>
        </details>
      </li>)}
    </ol>
    {run.memoryReferences?.length ? <details className="trace-references">
      <summary>本轮准备参考的记忆 · {run.memoryReferences.length} 条</summary>
      <p className="hint">记录的是准备时的版本，不证明回答遵循了它，也不代表当前版本。</p>
      {run.memoryReferences.map((item) => <div key={item.id}><code>{item.id}</code> · v{item.revision}</div>)}
      {run.memoryReferencesTruncated ? <p>引用记录已截断</p> : null}
    </details> : null}
  </div>;
}

export function RecordsPanel({ records, detail, onRefresh, onOpen, onBack, focusTool }: {
  records: RecordsState; detail: RecordDetailState; onRefresh: () => void;
  onOpen: (runId: string) => void; onBack: () => void; focusTool?: string | null;
}) {
  const selectedId = detail.status === "idle" ? null : detail.status === "ready" ? detail.run.runId : detail.runId;
  return <section className="card records">
    <div className="card-head">
      {selectedId ? <button className="ghost" onClick={onBack}>返回执行列表</button> : <span>执行记录</span>}
      <span className="hint">步骤、确认与工具回执 · 不自动重放</span>
      <button className="btn-secondary" onClick={onRefresh} disabled={records.status === "loading"}>刷新</button>
    </div>
    {records.status === "loading" ? <div className="muted">正在读取执行记录…</div> : null}
    {records.status === "unavailable" ? <div className="error">{EXECUTION_RECORDS_UNAVAILABLE}{records.message ? <div className="hint">{records.message}</div> : null}</div> : null}
    {records.status === "ready" && records.runs.length === 0 ? <div className="muted">暂无执行记录</div> : null}
    {records.status === "ready" ? <ModelUsagePanel page={records.modelUsage} {...(selectedId ? { runId: selectedId } : {})} /> : null}
    {records.status === "ready" && selectedId === null ? <div className="record-list">
      {records.runs.map((item) => <button key={item.runId} className={`record-row status-${item.status}`} onClick={() => onOpen(item.runId)}>
        <span className={`dot status-${item.status}`} />
        <span className="record-summary">{runSummary(item)}</span>
        <span className="hint">{formatRecordTime(item.startedAt)}</span>
      </button>)}
    </div> : null}
    {detail.status === "loading" ? <div className="muted">正在打开 {detail.runId}…</div> : null}
    {detail.status === "unavailable" ? <div className="error">{EXECUTION_RECORDS_UNAVAILABLE}</div> : null}
    {detail.status === "missing" ? <div className="muted">当前 Thread 没有这条记录</div> : null}
    {detail.status === "ready" ? <div className="record-detail">
      <div className="record-detail-head">
        <span>{runStatusLabel(detail.run.status)}</span>
        <span className="hint">{runPhaseLabel(detail.run.phase)} · {formatRecordTime(detail.run.startedAt)}{detail.run.phase === "consolidation" ? " · 不是用户任务" : ""}</span>
      </div>
      {detail.run.status === "failed" && detail.run.tools.some((item) => item.status === "completed") ? <div className="hint">这次 Run 失败，但下面已返回的工具回执仍有效。</div> : null}
      {detail.run.errorPreview ? <pre className="record-preview">{detail.run.errorPreview}</pre> : null}
      <SteerStatus records={detail.run.steers ?? []} />
      <RunTimeline key={detail.run.runId} run={detail.run} focusTool={focusTool} usageRecorded={records.status === "ready" && records.modelUsage !== undefined} />
    </div> : null}
  </section>;
}
