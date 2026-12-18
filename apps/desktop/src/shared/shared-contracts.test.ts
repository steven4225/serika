import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { defaultContextBudget, type ContextDiagnostics } from "@serika/assistant";
import { applyEvent, emptyLiveRun, overlayExecutionReceipts, rowsFromHistory, rowsFromToolActivity } from "../renderer/src/conversation.js";
import {
  EXECUTION_RECORDS_UNAVAILABLE, SHELL_PROGRESS_MAX_BYTES, SHELL_PROGRESS_MAX_EVENTS, ShellProgressBuffer,
  completedOutcome, describeComputerApproval, presentComputerResult, presentShellExec, runPhaseLabel,
  runStatusLabel, runSummary, toListRunsResponse, toolNote, toolStatusLabel, toolTone, utf8ByteLength, wrapExecutionQuery,
} from "./execution-records.js";
import {
  canSteerComposer, canSubmitComposer, contextInputBudget, contextOverview, contextPanelReducer,
  contextUsageLabel, conversationDraftError, historyPage, humanFacingTitle, initialContextPanel,
  isRawIdentifier, memoryErrorText, mergeSteerRecords, moduleNotificationCopy, preparationLabel,
  shouldSubmitComposer, steerFailureLabel, steerStatusLabel,
  type AssistantSteerRecord, type ExecutionRunRecord, type ExecutionToolRecord, type PendingApproval,
} from "./ui-contract.js";

const receipt = (overrides: Partial<ExecutionToolRecord> = {}): ExecutionToolRecord => ({
  toolCallId: "action-1", toolName: "computer_action", status: "completed",
  requestedAt: "2026-10-02T00:00:00.000Z", startedAt: "2026-10-02T00:00:00.000Z", finishedAt: "2026-10-02T00:00:01.000Z",
  inputPreview: "{}", inputTruncated: false, resultPreview: null, resultTruncated: false, errorPreview: null, shell: null,
  ...overrides,
});

describe("shared desktop contracts", () => {
  it("gates composer submission, steer admission, and steer record merging", () => {
    assert.equal(shouldSubmitComposer({ key: "Enter", shiftKey: false, isComposing: false }), true);
    assert.equal(shouldSubmitComposer({ key: "Enter", shiftKey: true, isComposing: false }), false);
    assert.equal(shouldSubmitComposer({ key: "Enter", shiftKey: false, isComposing: true }), false);
    assert.equal(shouldSubmitComposer({ key: "a", shiftKey: false, isComposing: false }), false);
    const primary = { kind: "running", runId: "run", phase: "primary" } as const;
    assert.equal(canSteerComposer(primary, true), true);
    assert.equal(canSteerComposer(primary, false), false);
    assert.equal(canSubmitComposer(primary, "task"), false);
    assert.equal(canSteerComposer({ ...primary, runId: null }, true), false);
    assert.equal(canSteerComposer({ ...primary, background: true }, true), false);
    assert.equal(canSteerComposer({ ...primary, phase: "consolidation" }, true), false);
    const bgSkill = { kind: "running", runId: "skill-run", phase: "skill", background: true } as const;
    assert.equal(canSubmitComposer(bgSkill), true);
    assert.equal(canSubmitComposer(bgSkill, "command"), false);
    assert.equal(canSubmitComposer({ kind: "running", runId: "manual", phase: "skill" }), false);

    const accepted: AssistantSteerRecord = { id: "r1", runId: "p1", text: "补充", status: "accepted", receivedAt: "2026-10-08T00:00:00Z" };
    const applied = { ...accepted, status: "applied" as const, messageId: "m1" };
    const merged = mergeSteerRecords(mergeSteerRecords([], accepted, "p1"), applied, "p1");
    assert.equal(merged.length === 1 && merged[0]?.status === "applied", true);
    assert.equal(mergeSteerRecords(merged, accepted, "p1"), merged);
    assert.equal(mergeSteerRecords(merged, { ...accepted, runId: "old" }, "p1"), merged);
    const withUnapplied = mergeSteerRecords(merged, { ...accepted, id: "r2", status: "not_applied", reason: "cancelled" }, "p1");
    assert.match(steerStatusLabel(withUnapplied[1]!), /未应用/);
    assert.doesNotMatch(steerStatusLabel(applied), /完成|已执行|成功/);
    assert.match(steerFailureLabel("stale"), /草稿已保留/);
  });

  it("presents computer and execution receipts without masking unknown, truncated, or denied effects", async () => {
    const output = { ok: true, dispatched: true, verified: false, effect: "confirmed" };
    assert.equal(presentComputerResult("computer_action", output)?.status, "dispatched");
    const history = rowsFromHistory([{ id: "m", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "computer_action", toolCallId: "action-1", state: "output-available", input: {}, output }] }]);
    assert.equal(history[0]?.kind === "tool" && history[0].status, "dispatched");
    const live = applyEvent({ ...emptyLiveRun, rows: [{ kind: "tool", key: "k", toolCallId: "action-1", toolName: "computer_action", status: "requested" }] }, {
      id: "e", type: "tool.call.completed", runId: "run", threadId: "t", sequence: 1, occurredAt: "2026-10-02T00:00:00.000Z",
      data: { toolCallId: "action-1", toolName: "computer_action", output },
    });
    assert.equal(live.rows[0]?.kind === "tool" && live.rows[0].status, "dispatched");
    assert.equal(toolTone(receipt({ resultPreview: JSON.stringify(output) })), "warn");
    assert.match(presentComputerResult("computer_action", { ...output, effect: "suspected_noop" })?.detail ?? "", /疑似未生效/);
    const unkRow = rowsFromToolActivity([{ toolCallId: "a", toolName: "computer_action", status: "failed", outcomeUnknown: true, summary: "lost", truncated: false }])[0];
    const incRow = rowsFromToolActivity([{ toolCallId: "a", toolName: "computer_action", status: "completed", summary: '{"ok":true', truncated: true }])[0];
    const shRow = overlayExecutionReceipts([], [receipt({ toolName: "shell_exec", resultTruncated: true, shell: { exitCode: 7, timedOut: false, cancelled: false } })])[0];
    assert.equal(unkRow?.kind === "tool" && unkRow.status, "unknown");
    assert.equal(incRow?.kind === "tool" && incRow.status, "incomplete");
    assert.equal(shRow?.kind === "tool" && shRow.status, "failed");

    const approval: PendingApproval = {
      approvalId: "a1", toolCallId: "c1", toolName: "computer_action", preview: "",
      input: { bundleId: "com.apple.TextEdit", pid: 123, windowId: 456, action: "type_text", observationId: "o1", elementToken: "e1", text: "<script>x</script>" },
    };
    assert.equal(describeComputerApproval(approval)?.windowId, 456);
    assert.equal(describeComputerApproval({ ...approval, input: { bundleId: "com.apple.TextEdit", action: "click" } }), undefined);
    assert.equal(describeComputerApproval({ ...approval, toolName: "computer_observe", input: { bundleId: "com.apple.TextEdit" } })?.allowLabel, "允许本次观察");

    const missing = receipt({ toolName: "read_file", resultPreview: JSON.stringify({ ok: false, error: { code: "FILE_NOT_FOUND" } }) });
    assert.equal(toolNote(missing), "文件不存在，未读取到内容");
    assert.equal(toolTone({ ...missing, status: "unknown" }), "unknown");
    assert.equal(toListRunsResponse(await wrapExecutionQuery(async () => { throw new Error("CONFLICT"); })).ok, false);
    assert.equal(EXECUTION_RECORDS_UNAVAILABLE.includes("空"), false);
    const failedRun: ExecutionRunRecord = {
      runId: "r1", threadId: "t1", phase: "primary", status: "failed", startedAt: "2026-09-29T12:00:00.000Z",
      finishedAt: "2026-09-29T12:01:00.000Z", resultTextPreview: null, resultTextTruncated: false, errorPreview: "err",
      tools: [receipt({ toolName: "write_file", resultPreview: '{"ok":true}' }), receipt({ toolCallId: "s1", toolName: "shell_exec", status: "unknown" })],
    };
    assert.match(runSummary(failedRun), /1 需核对.*1 已返回/);
    assert.equal(runStatusLabel("running"), "进行中");
    assert.equal(runPhaseLabel("consolidation"), "整理");
    assert.equal(toolStatusLabel("not_started"), "未执行");
    assert.equal(completedOutcome(receipt({ toolName: "shell_exec", shell: { exitCode: null, timedOut: true, cancelled: false } })), "exit null · Shell 超时");
  });

  it("tracks context budget, shell progress/results, bounded history pages, and human-facing labels", () => {
    const base: ContextDiagnostics = {
      threadId: "t", enabled: true, estimatorVersion: "char-half/v1",
      budget: { enabled: true, contextWindowTokens: 32768, maxOutputTokens: 4096, safetyMarginTokens: 1024, keepRecentTokens: 8192, summaryMaxOutputTokens: 1024 },
      latestValidCompaction: null, lastPreparation: null,
    };
    const daily = defaultContextBudget();
    assert.equal(contextInputBudget(daily), 256_000);
    assert.equal(contextInputBudget(base.budget), 27_648);
    assert.match(contextUsageLabel({ ...base, budget: daily, lastPreparation: { at: "now", outcome: "noop", compactionId: null, estimatedInputTokens: 256_001, error: null } }), /超过预算/);
    assert.equal(contextOverview({ ...base, lastPreparation: { at: "now", outcome: "failed", compactionId: null, estimatedInputTokens: null, error: { code: "MODEL_TIMEOUT", message: "超时" } } }).failed, true);
    const loaded = contextPanelReducer(contextPanelReducer(initialContextPanel, { type: "start", request: 1 }), { type: "result", request: 1, result: { ok: true, value: base } });
    const failed = contextPanelReducer(contextPanelReducer(loaded, { type: "start", request: 2 }), { type: "result", request: 2, result: { ok: false, error: { code: "READ_FAILED", message: "broken" } } });
    assert.equal(failed.value, base);
    assert.doesNotMatch(failed.error ?? "", /READ_FAILED|broken/);
    assert.equal(contextPanelReducer(contextPanelReducer(initialContextPanel, { type: "start", request: 2 }), { type: "result", request: 1, result: { ok: true, value: base } }).value, null);
    assert.match(preparationLabel("failed"), /未证明安装成功/);

    const buffer = new ShellProgressBuffer();
    buffer.apply({ toolCallId: "a", sequence: 2, stream: "stderr", text: "err", truncated: false });
    buffer.apply({ toolCallId: "a", sequence: 1, stream: "stdout", text: "out", truncated: false });
    assert.equal(buffer.view("a")?.stdout, "out");
    const big = new ShellProgressBuffer();
    const chunk = "a".repeat(40 * 1024);
    big.apply({ toolCallId: "a", sequence: 1, stream: "stdout", text: chunk, truncated: false });
    big.apply({ toolCallId: "a", sequence: 2, stream: "stdout", text: chunk, truncated: false });
    assert.equal(utf8ByteLength(big.view("a")!.stdout) === SHELL_PROGRESS_MAX_BYTES && big.view("a")?.stopped, true);
    const many = new ShellProgressBuffer();
    for (let i = 1; i <= SHELL_PROGRESS_MAX_EVENTS + 2; i += 1) {
      many.apply({ toolCallId: "a", sequence: i, stream: "stdout", text: "x", truncated: i >= SHELL_PROGRESS_MAX_EVENTS });
    }
    assert.equal(many.view("a")?.truncated, true);
    assert.equal(presentShellExec({ ok: true, exitCode: 0, termination: "exited", signal: null, cancelled: false, timedOut: false, output: "hi", truncated: true })?.status, "ok");
    assert.equal(presentShellExec({ ok: true, exitCode: null, termination: "signalled", signal: "SIGTERM", cancelled: false, timedOut: true, output: "", truncated: false })?.status, "timed_out");
    assert.equal(presentShellExec({ ok: true, exitCode: null, termination: "signalled", signal: "SIGTERM", cancelled: true, timedOut: false, output: "", truncated: false })?.status, "cancelled");
    assert.equal(presentShellExec({ ok: true, exitCode: 2, termination: "exited", signal: null, cancelled: false, timedOut: false, output: "", truncated: false })?.status, "failed");

    const messages = Array.from({ length: 120 }, (_, i) => ({ id: `m-${i}`, role: "assistant" as const, parts: [{ type: "text" as const, text: "x".repeat(32_000) }] }));
    const first = historyPage(messages, "t");
    assert.ok(first.beforeId && Buffer.byteLength(JSON.stringify(first)) < 2 * 1024 * 1024);
    assert.throws(() => historyPage(messages, "t", { beforeId: "missing" }), /历史位置/);

    const uuid = "6f1c2a90-7b34-41d2-9abc-0d11e22f3344";
    assert.equal(isRawIdentifier(uuid), true);
    assert.equal(humanFacingTitle(`周复盘 ${uuid}`, "当前对话"), "周复盘");
    assert.equal(moduleNotificationCopy("pomodoro", "番茄钟结束。 task-water").title, "番茄钟结束。");
    for (const code of ["MEMORY_TEMPORAL_CONFLICT", "MEMORY_REVISION_CONFLICT", "MEMORY_COMMIT_UNCERTAIN", "WRITE_FAILED"]) {
      assert.doesNotMatch(memoryErrorText({ code, message: `Conflict ${uuid} revision 3` }), /MEMORY_|6f1c2a90|revision/);
    }
    assert.match(conversationDraftError("长".repeat(23000)), /内容太长，请分段/);
  });
});
