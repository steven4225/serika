import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { simulateReadableStream, type UIMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { hashCanonicalJson } from "@serika/core";
import { createRuntimeApp } from "./app.js";
import { createAssistantController, type AssistantController } from "./assistant-controller.js";
import { createCompactionChecklist } from "./compaction-records.js";
import { blockLimits, emergencyFloorIds, fitSummaryLayer, layerMessage, reduceSummarySection, summaryText } from "./context-blocks.js";
import { defaultContextBudget, effectiveContextBudget } from "./context-budget.js";
import {
  COMPACT_PREFIX_HASH_VERSION,
  compactPrefixHash,
  contextSummaryFailurePaths,
  createAiSdkSummarizer,
  parseContextSummary,
  type ContextCompactionRecord,
  type ContextSummaryV2,
  type SummaryNormalization,
} from "./context-compaction.js";
import { reconcilePublishedSummary } from "./context-compactor.js";
import { createTaskTimeSource } from "./context-sources.js";
import { originalBlock } from "./context-source.js";
import { createForegroundTaskReference, placeForegroundTaskReference } from "./foreground-autonomy.js";
import { createTaskStore } from "./task-store.js";
import { createWorkTaskContextMessage } from "./work-task-context.js";
import { workTaskContinuation } from "./work-task-continuation.js";
import { createWorkTaskStore, workTaskPhase } from "./work-task-store.js";
import { collectTranscriptToolFacts } from "./work-summary.js";

const usage = {
  inputTokens: { total: 12, noCache: 12, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 12, text: 12, reasoning: undefined },
};

const sha256 = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeDir(prefix = "serika-handoff-195-"): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for handoff test condition");
    await delay(5);
  }
}

function modelTurn(calls: Array<{ id: string; name: string; input: unknown }>, text = "") {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start" as const, warnings: [] },
        ...calls.map((call) => ({
          type: "tool-call" as const,
          toolCallId: call.id,
          toolName: call.name,
          input: JSON.stringify(call.input),
        })),
        ...(calls.length === 0 && text.length > 0
          ? [
              { type: "text-start" as const, id: "txt" },
              { type: "text-delta" as const, id: "txt", delta: text },
              { type: "text-end" as const, id: "txt" },
            ]
          : []),
        {
          type: "finish" as const,
          finishReason: { unified: calls.length > 0 ? ("tool-calls" as const) : ("stop" as const), raw: undefined },
          usage,
        },
      ],
    }),
  };
}

function promptText(prompt: Parameters<MockLanguageModelV3["doStream"]>[0]["prompt"]): string {
  return prompt
    .map((message) =>
      typeof message.content === "string"
        ? message.content
        : message.content.map((part) => ("text" in part && typeof part.text === "string" ? part.text : JSON.stringify(part))).join("\n"))
    .join("\n---\n");
}

function assertCleanUserFacingReply(reply: string, forbiddenIds: readonly string[]): void {
  assert.doesNotMatch(reply, /\bchecklist\b|\bWorkTask\b|\brevision\b|\bsourcePrefixHash\b|\brunloom-/i);
  assert.doesNotMatch(reply, /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i);
  for (const id of forbiddenIds) {
    if (id.trim().length > 0) assert.equal(reply.includes(id), false, `reply leaked internal id ${id}`);
  }
}

const budget32k = effectiveContextBudget(defaultContextBudget(), {
  provider: "mock-provider",
  modelId: "mock-model-id",
  contextWindowTokens: 32_768,
  source: "configuration",
});

describe("Issue #195: structured context framing, summary categorization & emergency floor", () => {
  it("normalizes compact summary strings, rejects sabotaged schemas, reconciles read/write receipts, and strips internal jargon/IDs from context layers", async () => {
    const norms: SummaryNormalization[] = [];
    const parsedCompact = parseContextSummary(
      JSON.stringify({
        version: 2,
        goal: { text: "整理隔离目录材料并生成汇总报告", evidenceMessageIds: ["u1"] },
        constraints: "不改动原始材料",
        decisions: [
          { text: "仅输出中文结论", source: "user", status: "confirmed", evidenceMessageIds: ["u1"] },
          { text: "1. 按模块分节；2. 按风险优先级排序", source: "assistant", status: "proposed", evidenceMessageIds: ["a1"] },
        ],
        actions: [{ text: "等待用户选定汇总结构后写入报告", status: "not_executed", toolCallIds: [] }],
        pending: ["等待用户选择汇总结构（1 按模块 / 2 按风险）", { text: "写入并回读 notes/report.md", evidenceMessageIds: ["a1"] }],
        files: [{ path: "notes/source-a.md", purpose: "已读取指标原始材料" }],
        nextStep: "用户选定 1 或 2 后写入 notes/report.md 并用 read_file 回读核验",
      }),
      ["u1", "a1"],
      norms,
    );
    assert.ok(parsedCompact);
    assert.deepEqual(
      norms.map((item) => `${item.field}:${item.operation}`),
      ["constraints:string_to_item", "pending:string_to_item", "nextStep:string_to_item"],
    );
    assert.equal(parsedCompact.constraints[0]?.text, "不改动原始材料");
    assert.equal(parsedCompact.pending.length, 2);
    assert.equal(parsedCompact.nextStep?.text, "用户选定 1 或 2 后写入 notes/report.md 并用 read_file 回读核验");

    // Destructive / sabotaged summary payloads fail closed with exact diagnostic paths
    for (const bad of [
      JSON.stringify({ ...parsedCompact, nextStep: "   " }),
      JSON.stringify({ ...parsedCompact, pending: ["   "] }),
      JSON.stringify({ ...parsedCompact, decisions: ["未标明来源的决定"] }),
      JSON.stringify({ ...parsedCompact, goal: "字符串目标不允许跳过对象校验" }),
    ]) {
      assert.equal(parseContextSummary(bad, ["u1"]), undefined);
    }
    assert.deepEqual(contextSummaryFailurePaths(JSON.stringify({ ...parsedCompact, nextStep: "   " })), ["nextStep"]);
    assert.deepEqual(contextSummaryFailurePaths(JSON.stringify({ ...parsedCompact, goal: "bad-goal" })), ["goal"]);

    // Summarizer system prompt enforces categorization and forbids internal labels/UUIDs/revisions
    let summarizerSystem = "";
    const summarizerModel = new MockLanguageModelV3({
      doStream: async (opts) => {
        summarizerSystem = promptText(opts.prompt.filter((m) => m.role === "system"));
        return modelTurn([], JSON.stringify(parsedCompact));
      },
    });
    const completed = await createAiSdkSummarizer(summarizerModel).complete({
      prompt: "summarize",
      maxOutputTokens: 2_048,
      signal: AbortSignal.timeout(5_000),
    });
    assert.match(summarizerSystem, /source:user, status:confirmed/);
    assert.match(summarizerSystem, /source:assistant, status:proposed/);
    assert.match(summarizerSystem, /never write internal labels/);
    assert.ok(parseContextSummary(completed.text, ["u1"]));

    // originalBlock includes toolCallId & file path without inventing path on non-file tools
    const blockMessages: UIMessage[] = [
      {
        id: "m-tools",
        role: "assistant",
        parts: [
          { type: "dynamic-tool", toolName: "capability_status", toolCallId: "cap-1", state: "output-available", input: {}, output: { ok: true } },
          { type: "dynamic-tool", toolName: "read_file", toolCallId: "rd-1", state: "output-available", input: { path: "notes/source-a.md" }, output: { ok: true, content: "alpha" } },
        ],
      },
    ];
    const encodedBlock = JSON.parse(originalBlock(blockMessages).slice("Original block:\n".length)) as Array<{ tools: Array<Record<string, unknown>> }>;
    assert.deepEqual(encodedBlock[0]?.tools, [
      { id: "cap-1", name: "capability_status", status: "completed" },
      { id: "rd-1", name: "read_file", status: "completed", path: "notes/source-a.md" },
    ]);

    // Multi-round reconciliation: keeps prior completed actions, distinguishes read vs write+readback receipts, rejects fake files, and preserves nextStep when pending > 0
    const round1Messages: UIMessage[] = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "整理 notes/ 材料" }] },
      { id: "r1", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "read_file", toolCallId: "call-read-a", state: "output-available", input: { path: "notes/source-a.md" }, output: { ok: true, path: "notes/source-a.md" } }] },
      { id: "r2", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "read_file", toolCallId: "call-read-a2", state: "output-available", input: { path: "notes/source-a.md" }, output: { ok: true, path: "notes/source-a.md" } }] },
      { id: "a1", role: "assistant", parts: [{ type: "text", text: "请选择：1. 按模块；2. 按风险" }] },
    ];
    const round1 = reconcilePublishedSummary(
      {
        ...parsedCompact,
        files: [
          { text: "source a", path: "notes/source-a.md", purpose: "指标材料", evidenceMessageIds: ["r1"] },
          { text: "invented", path: "notes/forged.md", purpose: "伪造文件", evidenceMessageIds: ["r1"] },
        ],
        nextStep: null,
      },
      round1Messages,
      undefined,
    );
    assert.deepEqual(round1.files.map((f) => f.path), ["notes/source-a.md"]);
    assert.match(round1.files[0]!.text, /^Historical successful read receipt/);
    assert.equal(round1.files[0]!.evidenceMessageIds[0], "r2");
    assert.equal(round1.nextStep?.text, "等待用户选择汇总结构（1 按模块 / 2 按风险）");

    // Round 2: write_file followed by read_file readback on report.md keeps write receipt; Round 1 read file & completed action survive; previous nextStep survives null
    const round2Messages: UIMessage[] = [
      { id: "u2", role: "user", parts: [{ type: "text", text: "选 1" }] },
      { id: "pre-r", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "read_file", toolCallId: "call-pre", state: "output-available", input: { path: "notes/report.md" }, output: { ok: true, path: "notes/report.md" } }] },
      { id: "w1", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "write_file", toolCallId: "call-write", state: "output-available", input: { path: "notes/report.md" }, output: { ok: true, path: "notes/report.md" } }] },
      { id: "rb1", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "read_file", toolCallId: "call-readback", state: "output-available", input: { path: "notes/report.md" }, output: { ok: true, path: "notes/report.md" } }] },
    ];
    const round2 = reconcilePublishedSummary(
      {
        ...round1,
        pending: [{ text: "执行最终测试校验", evidenceMessageIds: ["u2"] }],
        nextStep: null,
      },
      round2Messages,
      { ...round1, nextStep: { text: "运行 node check.mjs 核验产物", evidenceMessageIds: ["u1"] } },
    );
    assert.deepEqual(round2.files.map((f) => f.path), ["notes/source-a.md", "notes/report.md"]);
    assert.match(round2.files[1]!.text, /^Historical successful write receipt/);
    assert.equal(round2.actions.some((a) => a.toolCallIds.includes("call-read-a") && a.status === "completed"), true);
    assert.equal(round2.nextStep?.text, "运行 node check.mjs 核验产物");

    // When pending is empty and nextStep is null, nextStep remains null
    const settled = reconcilePublishedSummary({ ...round2, pending: [], nextStep: null }, round2Messages, round2);
    assert.equal(settled.nextStep, null);

    // reduceSummarySection trims redundant older completed actions before dropping verified files
    const trimmedSection = reduceSummarySection(
      {
        ...round2,
        actions: [
          { text: "older read 1 " + "x".repeat(120), status: "completed", toolCallIds: ["c1"], evidenceMessageIds: ["u1"] },
          { text: "older read 2 " + "y".repeat(120), status: "completed", toolCallIds: ["c2"], evidenceMessageIds: ["u1"] },
          { text: "latest write", status: "completed", toolCallIds: ["c3"], evidenceMessageIds: ["u2"] },
        ],
      },
      165,
    );
    assert.equal(trimmedSection.files.length, 2);
    assert.deepEqual(trimmedSection.actions.map((a) => a.toolCallIds[0]), ["c3"]);

    // Labeled summaryText + layerMessage + fitSummaryLayer + checklist + workTaskContext + taskTimeSource never leak "Host checklist" or raw WorkTask/project IDs
    const rendered = summaryText(round1);
    assert.match(rendered, /^Goal: 整理隔离目录材料并生成汇总报告$/m);
    assert.match(rendered, /^Constraint: 不改动原始材料$/m);
    assert.match(rendered, /^Decision \(user\/confirmed\): 仅输出中文结论$/m);
    assert.match(rendered, /^Decision \(assistant\/proposed\): 1\. 按模块分节；2\. 按风险优先级排序$/m);
    assert.match(rendered, /^Pending: 等待用户选择汇总结构（1 按模块 \/ 2 按风险）$/m);
    assert.match(rendered, /^Action \(not_executed\): 等待用户选定汇总结构后写入报告$/m);
    assert.match(rendered, /^Action \(completed call-read-a\): /m);
    assert.match(rendered, /^File \(notes\/source-a\.md\): 指标材料$/m);
    assert.match(rendered, /^Next step: 等待用户选择汇总结构（1 按模块 \/ 2 按风险）$/m);

    const fakeRecord: ContextCompactionRecord = {
      v: 2,
      type: "thread.context.compacted",
      threadId: "t-1",
      id: "comp-1",
      previousCompactionId: null,
      firstKeptMessageIndex: 4,
      firstKeptMessageId: null,
      sourcePrefixHash: compactPrefixHash(round1Messages, 4),
      consolidationExcluded: true,
      summary: round1,
      layers: { index: [], recent: [{ firstMessageId: "u1", lastMessageId: "a1", timeRange: [null, null], summary: round1 }] },
      strategyVersion: "summary-json/v2",
      modelId: "mock",
      createdAt: "2026-12-20T00:00:00.000Z",
      metrics: { estimatedInputBefore: 100, estimatedInputAfter: 40, durationMs: 1, attempts: 1 },
    };
    assert.ok(fakeRecord.sourcePrefixHash.startsWith(`${COMPACT_PREFIX_HASH_VERSION}:`));
    assert.match(JSON.stringify(layerMessage(fakeRecord)), /never expose internal labels, IDs, UUIDs, or revisions/);
    assert.match(JSON.stringify(fitSummaryLayer(fakeRecord, 10).message), /never expose internal labels, IDs, UUIDs, or revisions/);

    // Multi-segment fitSummaryLayer preserves cumulative files in the latest segment and deduplicated fallback before dropping to minimum
    const fourSegmentRecord: ContextCompactionRecord = {
      ...fakeRecord,
      summary: round2,
      layers: {
        index: [],
        recent: [
          { firstMessageId: "u1", lastMessageId: "a1", timeRange: [null, null], summary: round1 },
          { firstMessageId: "u2", lastMessageId: "a2", timeRange: [null, null], summary: round2 },
          { firstMessageId: "u3", lastMessageId: "a3", timeRange: [null, null], summary: round2 },
          { firstMessageId: "u4", lastMessageId: "a4", timeRange: [null, null], summary: round2 },
        ],
      },
    };
    const fitted32k = fitSummaryLayer(fourSegmentRecord, 800);
    assert.equal(fitted32k.fits, true);
    assert.match(JSON.stringify(fitted32k.message), /File \(notes\/source-a\.md\): 指标材料/);
    assert.match(JSON.stringify(fitted32k.message), /File \(notes\/report\.md\): write_file/);
    const fittedFilesOnly = fitSummaryLayer(
      {
        ...fourSegmentRecord,
        layers: {
          index: [],
          recent: fourSegmentRecord.layers!.recent.map((seg) => ({
            ...seg,
            summary: {
              ...seg.summary,
              actions: [{ text: "completed " + "z".repeat(400), status: "completed", toolCallIds: ["big"], evidenceMessageIds: ["u1"] }],
            },
          })),
        },
      },
      480,
    );
    assert.equal(fittedFilesOnly.fits, true);
    assert.match(JSON.stringify(fittedFilesOnly.message), /File \(notes\/source-a\.md\): 指标材料/);
    assert.doesNotMatch(JSON.stringify(fittedFilesOnly.message), /Action \(completed big\)/);

    // capability_status read-only snapshot is classified as completed (not bogus unknown side effect), while unclassified tool output stays unknown
    const capFacts = collectTranscriptToolFacts([
      {
        id: "m-cap",
        role: "assistant",
        parts: [
          { type: "dynamic-tool", toolName: "capability_status", toolCallId: "cap-1", state: "output-available", input: {}, output: { modules: [], tools: [] } },
          { type: "dynamic-tool", toolName: "external_custom", toolCallId: "ext-1", state: "output-available", input: {}, output: { modules: [], tools: [] } },
        ],
      },
    ]);
    assert.deepEqual(
      capFacts.map((f) => [f.toolCallId, f.status]),
      [
        ["cap-1", "completed"],
        ["ext-1", "unknown"],
      ],
    );

    const taskUuid = "123e4567-e89b-12d3-a456-426614174000";
    const runUuid = "987e6543-e21b-34d3-b456-426614174999";
    const critId = "crit-internal-uuid-99";
    const taskFixture = {
      id: taskUuid,
      revision: 7,
      threadId: "t-1",
      goal: "整理报告",
      constraints: ["不改原件"],
      kind: "work" as const,
      status: "pending" as const,
      effectReviewRequired: false,
      acceptanceOpen: false,
      runIds: [runUuid],
      delivery: null,
      reconciliations: [{ id: "rec-1", runId: runUuid, actor: "human" as const, observedOutcome: "not_applied" as const, decision: "continue" as const, note: "已人工确认未写入", confirmedAt: "2026-12-20T00:00:00.000Z" }],
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
      acceptance: [{ id: critId, description: "生成 notes/report.md", method: "automatic" as const, required: true, status: "not_run" as const, evidenceRefs: [], note: null, verification: { kind: "artifact_exists" as const, path: "notes/report.md" } }],
    };
    const wtContext = createWorkTaskContextMessage(
      taskFixture,
      workTaskContinuation(taskFixture, {
        runId: runUuid,
        threadId: "t-1",
        workTaskId: taskUuid,
        phase: "primary",
        status: "completed",
        startedAt: "2026-12-20T00:00:00.000Z",
        finishedAt: "2026-12-20T00:00:00.000Z",
        resultTextPreview: "请选择方案 1 或 2",
        resultTextTruncated: false,
        errorPreview: null,
        tools: [{ toolCallId: "tc-1", toolName: "read_file", status: "completed", requestedAt: "2026-12-20T00:00:00.000Z", startedAt: "2026-12-20T00:00:00.000Z", finishedAt: "2026-12-20T00:00:00.000Z", inputPreview: "{}", inputTruncated: false, resultPreview: "{}", resultTruncated: false, errorPreview: null, shell: null, fileInput: { path: "notes/source-a.md" } }],
      }),
    )!;
    assert.deepEqual(wtContext.metadata, { source: "work-task", workTaskId: taskUuid, revision: 7 });
    const wtBody = wtContext.parts[0]?.type === "text" ? wtContext.parts[0].text : "";
    assert.equal(wtBody.includes(taskUuid), false);
    assert.equal(wtBody.includes(runUuid), false);
    assert.equal(wtBody.includes(critId), false);
    assert.doesNotMatch(wtBody, /"revision"\s*:/);

    assert.match(wtBody, /"description":"生成 notes\/report\.md"/);

    const normalState = createCompactionChecklist({ workTask: taskFixture, messages: round1Messages, permissions: undefined, maxTokens: 2_000 });
    const overflowState = createCompactionChecklist({ workTask: taskFixture, messages: round1Messages, permissions: undefined, maxTokens: 1 });
    const normalBody = normalState.parts[0]?.type === "text" ? normalState.parts[0].text : "";
    assert.match(normalBody, /"unfinished":\{"status":"pending","criteria":\[\{"description":"生成 notes\/report\.md","status":"not_run"\}\]/);
    for (const stateMsg of [normalState, overflowState]) {
      const body = stateMsg.parts[0]?.type === "text" ? stateMsg.parts[0].text : "";
      assert.match(body, /^Internal host state/);
      assert.doesNotMatch(body, /Host checklist|Checklist overflow/);
      assert.equal(body.includes(taskUuid), false);
      assert.equal(body.includes(critId), false);
    }

    const projectContext = await createTaskTimeSource({ id: "proj-internal-999", name: "demo", directory: "/tmp/demo", kind: "folder" }).collect({
      messages: [],
      signal: new AbortController().signal,
      primary: true,
      now: new Date("2026-12-20T06:00:00.000Z"),
      timeZone: "Asia/Shanghai",
      user: undefined,
      query: "",
    });
    const projectPart = projectContext.messages?.["task-time"]?.parts[1];
    const projectText = projectPart?.type === "text" ? projectPart.text : "";
    assert.equal(projectText.includes("proj-internal-999"), false);
    assert.match(projectText, /"name":"demo"/);

    // taskEnabled: false omits task_write instructions while keeping local offset time, receivedAt, and Host-selected project.
    const disabledTaskCtx = await createTaskTimeSource(
      { id: "proj-internal-999", name: "demo", directory: "/tmp/demo", kind: "folder" },
      { taskEnabled: false },
    ).collect({
      messages: [],
      signal: new AbortController().signal,
      primary: true,
      now: new Date("2026-12-20T06:00:00.000Z"),
      timeZone: "Asia/Shanghai",
      user: { id: "u-recv", role: "user", parts: [], metadata: { receivedAt: "2026-12-20T05:55:00.000Z" } },
      query: "",
    });
    const disabledMsg = disabledTaskCtx.messages?.["task-time"];
    assert.equal(disabledMsg?.id, "runloom-task-instructions");
    assert.equal(disabledMsg?.role, "assistant");
    const disabledTimeText = disabledMsg?.parts[0]?.type === "text" ? disabledMsg.parts[0].text : "";
    assert.equal(disabledTimeText, "Current local time: 2026-12-20T14:00+08:00 (Asia/Shanghai). Current user message received at: 2026-12-20T13:55+08:00.");
    assert.equal(disabledTimeText.includes("task_write"), false);
    assert.equal(disabledMsg?.parts[1]?.type === "text" ? disabledMsg.parts[1].text : "", projectText);

    const enabledTaskCtx = await createTaskTimeSource(
      { id: "proj-internal-999", name: "demo", directory: "/tmp/demo", kind: "folder" },
      { taskEnabled: true },
    ).collect({
      messages: [],
      signal: new AbortController().signal,
      primary: true,
      now: new Date("2026-12-20T06:00:00.000Z"),
      timeZone: "Asia/Shanghai",
      user: undefined,
      query: "",
    });
    const enabledTimeText = enabledTaskCtx.messages?.["task-time"]?.parts[0]?.type === "text" ? enabledTaskCtx.messages["task-time"].parts[0].text : "";
    assert.match(enabledTimeText, /task_write/);
    assert.match(enabledTimeText, /2026-12-20T14:00\+08:00/);

    // Foreground task reference & synchronous emergency floor preserve preceding pure-text assistant options reply
    const uOrig: UIMessage = { id: "u-orig", role: "user", parts: [{ type: "text", text: "选 1" }] };
    const steerMsg: UIMessage = { id: "u-steer", role: "user", metadata: { source: "steer" }, parts: [{ type: "text", text: "补充：标题用中文" }] };
    const fgRef = createForegroundTaskReference(uOrig, [uOrig, steerMsg]);
    const placed = placeForegroundTaskReference([fgRef]);
    assert.equal(placed.at(-1)?.id, "runloom-foreground-task");
    assert.match(JSON.stringify(placed.at(-1)), /resolve it against the pending options and nextStep/);

    const floor = emergencyFloorIds([
      { id: "u-goal", role: "user", parts: [{ type: "text", text: "整理材料" }] },
      { id: "m-tool", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "read_file", toolCallId: "t1", state: "output-available", input: {}, output: { ok: true } }] },
      { id: "a-options", role: "assistant", parts: [{ type: "text", text: "请选择：1. 模块版；2. 风险版" }] },
      { id: "u-short", role: "user", parts: [{ type: "text", text: "选 1" }] },
    ]);
    assert.equal(floor.has("a-options"), true);
    assert.equal(floor.has("u-short"), true);
    assert.equal(floor.has("m-tool"), true);
    assert.equal(floor.has("u-goal"), false);
  });
});

describe("Issue #195: foreground handoff -> compaction -> user decision -> short reply -> receipt-verified completion", () => {
  it("investigates capabilities/files first, retains pending options & nextStep across background compaction, and completes WorkTask verification after a short user reply", async () => {
    const root = await makeDir("serika-handoff-pos-");
    const workspace = join(root, "workspace");
    const notesDir = join(workspace, "notes");
    await mkdir(notesDir, { recursive: true });

    const blockChars = blockLimits(budget32k).recent * 2 + 1_024;
    const rawMaterialA = `# 季度稳定性材料 A\n核心指标：成功率 99.4%，冷启动 1.2s。\n背景附录：${"甲".repeat(Math.floor(blockChars / 2))}\n`;
    const rawMaterialB = `# 季度稳定性材料 B\n待定口径：模板一按模块归档；模板二按风险分级。\n背景附录：${"乙".repeat(Math.floor(blockChars / 2))}\n`;
    const rawArchive = `# 历史补充归档\n无额外格式禁令，仅保持原始材料只读。\n归档正文：${"丁".repeat(blockChars)}\n`;
    await writeFile(join(notesDir, "material-a.md"), rawMaterialA);
    await writeFile(join(notesDir, "material-b.md"), rawMaterialB);
    await writeFile(join(notesDir, "archive.md"), rawArchive);
    await writeFile(
      join(workspace, "verify-report.mjs"),
      [
        "import assert from 'node:assert/strict';",
        "import { readFileSync } from 'node:fs';",
        "const text = readFileSync('notes/handoff-report.md', 'utf8');",
        "assert.ok(text.includes('模板一：按模块归档'));",
        "assert.ok(text.includes('99.4%'));",
        "console.log('verified-ok');",
      ].join("\n") + "\n",
    );

    const configPath = join(root, "config.json");
    await writeFile(
      configPath,
      JSON.stringify({
        version: 2,
        projectDirectory: workspace,
        authorizedDirectories: [{ path: workspace, access: "readwrite" }],
        modules: { "read-file": { enabled: true }, shell: { enabled: true }, task: { enabled: true }, memory: { enabled: false } },
        contextCompaction: budget32k,
        modelContextWindows: [{ provider: "mock-provider", modelId: "mock-model-id", contextWindowTokens: budget32k.contextWindowTokens }],
        run: { maxSteps: 12, totalTimeoutMs: 30_000 },
      }),
    );

    const expectedReport = "# 季度稳定性汇总（模板一：按模块归档）\n\n- 核心指标：成功率 99.4%，冷启动 1.2s。\n- 原始材料保持未改动。\n";
    const observedPrompts: string[] = [];
    let chatStep = 0;

    const chatModel = new MockLanguageModelV3({
      doStream: async (req) => {
        const fullPrompt = promptText(req.prompt);
        observedPrompts.push(fullPrompt);
        const step = ++chatStep;

        // Every primary call must carry read-only diagnostic guidance and zero internal checklist headers
        assert.match(fullPrompt, /inspect current evidence first with available read-only diagnostics/);
        assert.doesNotMatch(fullPrompt, /Host checklist:|Checklist overflow/);

        if (step === 1) {
          // Run 1 Step 1: Uncertain about registered tools & directory contents -> run read-only diagnostics first
          return modelTurn([
            { id: "diag-cap", name: "capability_status", input: {} },
            { id: "diag-dir", name: "list_directory", input: { path: "notes" } },
          ]);
        }
        if (step === 2) {
          // Run 1 Step 2: Read both discovered materials (crossing 32K recent compaction threshold)
          assert.match(fullPrompt, /material-a\.md/);
          assert.match(fullPrompt, /material-b\.md/);
          return modelTurn([
            { id: "read-a", name: "read_file", input: { path: "notes/material-a.md" } },
            { id: "read-b", name: "read_file", input: { path: "notes/material-b.md" } },
          ]);
        }
        if (step === 3) {
          // Run 1 Step 3: Present concise, concrete options to user without internal jargon
          return modelTurn(
            [],
            "已核对当前可用工具与 notes 目录下的两份材料（成功率 99.4%，冷启动 1.2s）。两份材料存在两种汇总口径，请拍板选择：\n1. 按模块归档（保留稳定性与冷启动指标明细）\n2. 按风险分级（仅列出待跟进风险项）",
          );
        }
        if (step === 4) {
          // Run 2 Step 1: Side check on archive.md pushes Run 1's options reply into background compaction!
          return modelTurn([{ id: "read-arch", name: "read_file", input: { path: "notes/archive.md" } }]);
        }
        if (step === 5) {
          return modelTurn([], "已读完 notes/archive.md，确认无额外格式限制。请在方案 1（按模块归档）或方案 2（按风险分级）中回复你的选择。");
        }
        if (step === 6) {
          // Run 3 Step 1 (after multi-round background compaction + user's short reply "选 1"):
          // Verify raw material bodies were compacted away while labeled Goal/Decision/Pending/Files/Next step survived!
          assert.doesNotMatch(fullPrompt, /甲{200}/);
          assert.doesNotMatch(fullPrompt, /丁{200}/);
          assert.match(fullPrompt, /Goal: 整理季度材料生成 notes\/handoff-report\.md/);
          assert.match(fullPrompt, /Constraint: 不修改原始材料/);
          assert.match(fullPrompt, /Decision \(assistant\/proposed\): 1\. 按模块归档；2\. 按风险分级/);
          assert.match(fullPrompt, /Pending: 等用户选口径（1 模块 \/ 2 风险）/);
          assert.match(fullPrompt, /File \(notes\/material-b\.md\): /);
          assert.match(fullPrompt, /File \(notes\/archive\.md\): /);
          assert.match(fullPrompt, /Next step: 按所选口径写 notes\/handoff-report\.md 并回读校验/);
          assert.match(fullPrompt, /选 1/);
          return modelTurn([{ id: "write-rep", name: "write_file", input: { path: "notes/handoff-report.md", content: expectedReport } }]);
        }
        if (step === 7) {
          // Run 3 Step 2: Intentionally attempt premature finish before readback/verify to exercise createWorkTaskFinishCheck feedback!
          return modelTurn([], "已写入报告草稿。");
        }
        if (step === 8) {
          // Run 3 Step 3: Completion check requests missing readback + verify command without leaking criterion.id!
          assert.match(fullPrompt, /Do not end this task yet/);
          assert.equal(fullPrompt.includes("crit-report-195"), false);
          assert.equal(fullPrompt.includes("crit-verify-195"), false);
          return modelTurn([
            { id: "readback-rep", name: "read_file", input: { path: "notes/handoff-report.md" } },
            { id: "verify-sh", name: "shell_exec", input: { command: `${JSON.stringify(process.execPath)} verify-report.mjs`, cwd: "." } },
            { id: "read-host-state", name: "history_read", input: { id: "runloom-compaction-checklist" } },
          ]);
        }
        return modelTurn([], "已按你选择的「按模块归档」口径生成 notes/handoff-report.md，并完成文件回读与校验脚本核对（成功率 99.4%，原始材料未改动）。");
      },
    });

    let summarizerCalls = 0;
    let sawReadToolInOriginalBlock = false;
    let sawPreviousSummaryCarryForward = false;
    const backgroundSummarizerModel = new MockLanguageModelV3({
      doStream: async (req) => {
        summarizerCalls += 1;
        const sumPrompt = promptText(req.prompt);
        assert.doesNotMatch(sumPrompt, /Host checklist/);
        if (sumPrompt.includes('"id":"read-a"')) {
          assert.match(sumPrompt, /"id":"read-a","name":"read_file","status":"completed","path":"notes\/material-a\.md"/);
          sawReadToolInOriginalBlock = true;
        }
        if (summarizerCalls > 1 && !sumPrompt.includes("Previous summary: none")) {
          sawPreviousSummaryCarryForward = true;
        }
        return modelTurn(
          [],
          JSON.stringify({
            version: 2,
            goal: { text: "整理季度材料生成 notes/handoff-report.md", evidenceMessageIds: ["u1"] },
            constraints: ["不修改原始材料"],
            decisions: [{ text: "1. 按模块归档；2. 按风险分级", source: "assistant", status: "proposed", evidenceMessageIds: ["a1"] }],
            actions: [{ text: "等用户选口径后写报告", status: "not_executed", toolCallIds: [] }],
            pending: ["等用户选口径（1 模块 / 2 风险）"],
            files: [
              { path: "notes/material-a.md", purpose: "指标材料" },
              { path: "notes/material-b.md", purpose: "口径候选" },
              { path: "notes/archive.md", purpose: "归档确认" },
            ],
            nextStep: "按所选口径写 notes/handoff-report.md 并回读校验",
            ...(sumPrompt.includes("farIndex") ? { farIndex: "季度材料与归档核对" } : {}),
          }),
        );
      },
    });

    const tasksJsonPath = join(root, "data", "tasks.json");
    const app = await createRuntimeApp({
      directory: join(root, "transcripts"),
      assistant: { dataDirectory: join(root, "data"), threadId: "thread-handoff-195", configPath },
      modelAlias: "scripted",
      model: chatModel,
      backgroundModel: backgroundSummarizerModel,
      output: new PassThrough(),
      env: {},
      cwd: root,
      project: { id: "proj-secret-hash-195", directory: workspace, name: "workspace", kind: "folder" },
    });
    const controller: AssistantController = createAssistantController(app);
    const approvals: string[] = [];
    const seenApprovals = new Set<string>();
    const unsubscribe = controller.subscribe((event) => {
      if (event.type === "approval" && event.approval.preview.trim() && !seenApprovals.has(event.approval.approvalId)) {
        seenApprovals.add(event.approval.approvalId);
        approvals.push(event.approval.toolName);
        assert.equal(controller.confirm({ approvalId: event.approval.approvalId, decision: "allow" }), true);
      }
    });

    try {
      const verifyCommand = `${JSON.stringify(process.execPath)} verify-report.mjs`;
      const createdTask = await controller.workTasks.create({
        goal: "检查 notes 目录材料，按确认口径生成 notes/handoff-report.md 并通过校验脚本",
        constraints: ["不修改原始材料"],
        acceptance: [
          {
            id: "crit-report-195",
            description: "生成并回读 notes/handoff-report.md",
            method: "automatic",
            required: true,
            verification: { kind: "artifact_exists", path: "notes/handoff-report.md", requireReadback: true },
          },
          {
            id: "crit-verify-195",
            description: "校验脚本退出码为 0",
            method: "automatic",
            required: true,
            verification: { kind: "shell_exit_zero", command: verifyCommand, cwd: "." },
          },
          {
            id: "crit-human-195",
            description: "用户确认汇总表达清晰",
            method: "human",
            required: true,
            verification: { kind: "human" },
          },
        ],
      });
      assert.ok(createdTask.ok);
      const taskId = createdTask.value.id;

      // Phase 1: Initial handoff Run (completionCheck: false on exploratory Run 1 or ordinary chat handoff before final delivery Run)
      const run1 = await controller.workTasks.run(
        {
          id: taskId,
          expectedRevision: createdTask.value.revision,
          instruction: "请检查 notes 目录下的材料，整理成 notes/handoff-report.md 并完成核验；不修改原始材料。",
          completionCheck: false,
        },
        { desktopEntry: true },
      );
      assert.ok(run1.ok);
      await waitFor(() => controller.getSnapshot().state.kind === "idle");

      const firstReply = controller.getSnapshot().lastPrimaryResult?.text ?? "";
      assert.match(firstReply, /1\. 按模块归档/);
      assert.match(firstReply, /2\. 按风险分级/);
      assertCleanUserFacingReply(firstReply, [taskId, run1.runId, "proj-secret-hash-195", "crit-report-195"]);

      // Wait for idle multi-round background compaction queue to drain completely and persist v2 records on disk
      const waitForCompactionSettled = async (minCount: number): Promise<void> => {
        await waitFor(async () => {
          const diag = await controller.getContextDiagnostics();
          const records = await app.store.getContextCompactions("thread-handoff-195");
          return diag.ok && !diag.value.background?.queued && !diag.value.background?.running && records.length >= minCount;
        });
      };

      await waitForCompactionSettled(2);
      assert.equal(sawReadToolInOriginalBlock, true);
      assert.equal(sawPreviousSummaryCarryForward, true);
      const afterRun1Compaction = ((await app.store.getContextCompactions("thread-handoff-195")) as unknown as ContextCompactionRecord[]).at(-1)!;
      assert.equal(afterRun1Compaction.summary.files.some((file) => file.path === "notes/material-b.md"), true);
      assert.equal(afterRun1Compaction.summary.actions.some((action) => action.status === "completed"), true);

      // Phase 1b: Brief side check reads archive.md so Run 1's options reply itself gets compacted into the summary layer
      const pausedAfterRun1 = await controller.workTasks.get(taskId);
      assert.ok(pausedAfterRun1.ok);
      assert.equal(workTaskPhase(pausedAfterRun1.value), "paused");
      const countBeforeSideCheck = (await app.store.getContextCompactions("thread-handoff-195")).length;
      const sideCheckRun = await controller.workTasks.run(
        {
          id: taskId,
          expectedRevision: pausedAfterRun1.value.revision,
          instruction: "拍板前顺便确认 notes/archive.md 是否有额外格式限制。",
          completionCheck: false,
        },
        { desktopEntry: true },
      );
      assert.ok(sideCheckRun.ok);
      await waitFor(() => controller.getSnapshot().state.kind === "idle");
      await waitForCompactionSettled(countBeforeSideCheck + 1);

      const compactions = (await app.store.getContextCompactions("thread-handoff-195")) as unknown as ContextCompactionRecord[];
      const persistedCompaction = compactions.at(-1)!;
      const historyBeforeFinalChoice = await controller.getHistory();
      assert.equal(
        persistedCompaction.sourcePrefixHash,
        compactPrefixHash(historyBeforeFinalChoice, persistedCompaction.firstKeptMessageIndex),
      );
      assert.ok(persistedCompaction.sourcePrefixHash.startsWith("compact-prefix/jcs-sha256:v1:"));
      assert.equal(persistedCompaction.summary.decisions[0]?.status, "proposed");
      assert.equal(persistedCompaction.summary.pending.length, 1);
      assert.ok(persistedCompaction.summary.nextStep !== null);
      assert.equal(persistedCompaction.summary.files.some((file) => file.path === "notes/archive.md"), true);
      assert.equal(persistedCompaction.summary.actions.some((action) => action.status === "completed"), true);

      const pausedTask = await controller.workTasks.get(taskId);
      assert.ok(pausedTask.ok);
      assert.equal(workTaskPhase(pausedTask.value), "paused");

      // Phase 2: User sends short reply "选 1" -> resumes task with full completionCheck + automatic receipt verification
      const run2 = await controller.workTasks.run(
        {
          id: taskId,
          expectedRevision: pausedTask.value.revision,
          instruction: "选 1",
          completionCheck: true,
        },
        { desktopEntry: true },
      );
      assert.ok(run2.ok);
      await waitFor(() => controller.getSnapshot().state.kind === "idle");

      const finalResult = controller.getSnapshot().lastPrimaryResult;
      assert.equal(finalResult?.status, "completed");
      assert.equal(finalResult?.completion?.reason, "delivered");
      assertCleanUserFacingReply(finalResult?.text ?? "", [taskId, run1.runId, run2.runId, "proj-secret-hash-195", "crit-report-195", "crit-verify-195"]);
      for (const prompt of observedPrompts) {
        assert.equal(prompt.includes(taskId), false, "model prompt must not expose WorkTask UUID");
        assert.equal(prompt.includes("proj-secret-hash-195"), false, "model prompt must not expose internal project.id");
      }

      // Permission boundary remained intact: capability_status auto-approved read-only, while task directory access & host shell each required explicit approval
      assert.equal(approvals.includes("capability_status"), false);
      assert.equal(approvals.includes("list_directory"), true);
      assert.equal(approvals.includes("shell_exec"), true);

      // Verify on-disk artifact bytes, untouched source materials, and automatic receipt verification settlement
      assert.equal(await readFile(join(notesDir, "handoff-report.md"), "utf8"), expectedReport);
      assert.equal(await readFile(join(notesDir, "material-a.md"), "utf8"), rawMaterialA);
      assert.equal(await readFile(join(notesDir, "material-b.md"), "utf8"), rawMaterialB);

      const awaitingHuman = await controller.workTasks.get(taskId);
      assert.ok(awaitingHuman.ok);
      assert.equal(workTaskPhase(awaitingHuman.value), "awaiting_acceptance");
      assert.deepEqual(
        awaitingHuman.value.acceptance.map((c) => [c.id, c.status]),
        [
          ["crit-report-195", "passed"],
          ["crit-verify-195", "passed"],
          ["crit-human-195", "not_run"],
        ],
      );
      const artifactEvidence = awaitingHuman.value.delivery?.evidence.find((e) => e.kind === "artifact");
      assert.equal(artifactEvidence?.kind === "artifact" && artifactEvidence.sha256, sha256(expectedReport));

      // Explicit human acceptance closes the task cleanly, and TaskStore v5 format + JCS SHA-256 v1 hash remain untouched
      const completedTask = await controller.workTasks.recordHumanAcceptance({
        id: taskId,
        expectedRevision: awaitingHuman.value.revision,
        criterionId: "crit-human-195",
        decision: "passed",
        note: "口径与数据核对无误",
      });
      assert.ok(completedTask.ok);
      assert.equal(completedTask.value.status, "completed");
      assert.equal(workTaskPhase(completedTask.value), "completed");

      const rawTasksDoc = JSON.parse(await readFile(tasksJsonPath, "utf8")) as { version: number; tasks: unknown[] };
      assert.equal(rawTasksDoc.version, 5);
      assert.equal((await createTaskStore(tasksJsonPath).list()).ok, true);
      assert.equal((await createWorkTaskStore(createTaskStore(tasksJsonPath), { workspace }).list()).ok, true);
      assert.equal(
        hashCanonicalJson({ b: [1, "é", null, true], a: { z: 1.5, y: "x" } }),
        "jcs-sha256:v1:3b0bb619aa6c21f96d92030910b4e9915061ce2cdac45d5e5fbb9959c954ba10",
      );
    } finally {
      unsubscribe();
      await controller.shutdown();
    }
  });
});

describe("Issue #195: cancellation & TOOL_OUTCOME_UNKNOWN non-replay across compaction", () => {
  it("keeps pre-dispatch cancel silent (not_started) while locking post-dispatch TOOL_OUTCOME_UNKNOWN against automatic replay even after compaction", async () => {
    const root = await makeDir("serika-handoff-neg-");
    const workspace = join(root, "workspace");
    const binDir = join(root, "bin");
    const homeDir = join(root, "home");
    await Promise.all([mkdir(workspace, { recursive: true }), mkdir(binDir, { recursive: true }), mkdir(homeDir, { recursive: true })]);

    // 1. Pre-dispatch cancellation while waiting at confirmation card: zero dispatch, tool status not_started, WorkTask paused
    const preCancelConfig = join(root, "pre-cancel-config.json");
    await writeFile(
      preCancelConfig,
      JSON.stringify({
        version: 2,
        projectDirectory: workspace,
        authorizedDirectories: [{ path: workspace, access: "readwrite" }],
        modules: { "read-file": { enabled: true }, task: { enabled: true } },
      }),
    );
    const neverWrittenPath = join(workspace, "never-written.md");
    let preStep = 0;
    const preApp = await createRuntimeApp({
      directory: join(root, "tr-pre"),
      assistant: { dataDirectory: join(root, "data-pre"), threadId: "th-pre", configPath: preCancelConfig },
      modelAlias: "scripted",
      model: new MockLanguageModelV3({
        doStream: async () =>
          ++preStep === 1
            ? modelTurn([{ id: "pre-w1", name: "write_file", input: { path: "never-written.md", content: "should-not-exist" } }])
            : modelTurn([], "cancelled"),
      }),
      output: new PassThrough(),
      env: {},
      cwd: root,
    });
    const preCtrl = createAssistantController(preApp);
    let staleApprovalId = "";
    const offPre = preCtrl.subscribe((event) => {
      if (event.type === "approval" && event.approval.preview.trim() && !staleApprovalId) {
        staleApprovalId = event.approval.approvalId;
        void preCtrl.cancel();
      }
    });
    try {
      const preTask = await preCtrl.workTasks.create({
        goal: "测试审批前取消",
        acceptance: [{ id: "h", description: "人工核对", method: "human", required: true, verification: { kind: "human" } }],
      });
      assert.ok(preTask.ok);
      const startedPre = await preCtrl.workTasks.run({ id: preTask.value.id, expectedRevision: preTask.value.revision });
      assert.ok(startedPre.ok);
      await waitFor(() => preCtrl.getSnapshot().state.kind === "idle");

      assert.equal(preCtrl.confirm({ approvalId: staleApprovalId, decision: "allow" }), false);
      await assert.rejects(lstat(neverWrittenPath), { code: "ENOENT" });
      const preRunReceipt = await preCtrl.runs.get(startedPre.runId);
      assert.equal(preRunReceipt?.tools[0]?.status, "not_started");
      assert.equal(preRunReceipt?.tools[0]?.startedAt, null);
      const settledPreTask = await preCtrl.workTasks.get(preTask.value.id);
      assert.equal(settledPreTask.ok && workTaskPhase(settledPreTask.value), "paused");
    } finally {
      offPre();
      await preCtrl.shutdown();
    }

    // 2. Post-dispatch TOOL_OUTCOME_UNKNOWN via Herdr Pi control + background compaction + short user reply "继续":
    //    External effect dispatched ONCE, summary reconciles unknown status even if summarizer lies "completed", WorkTask locked in needs_review, zero replay!
    const callsLog = join(root, "herdr-calls.jsonl");
    const sideEffectMarker = join(root, "dispatched-count.txt");
    await writeFile(
      join(binDir, "herdr"),
      `#!${process.execPath}
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const argv = process.argv.slice(2);
appendFileSync(${JSON.stringify(callsLog)}, JSON.stringify(argv) + '\\n');
const id = { pane_id: 'w1:p1', terminal_id: 't1' };
const agent = { ...id, agent: 'pi', agent_status: 'idle', state_change_seq: 1 };
if (argv[0] === 'session') console.log(JSON.stringify({ sessions: [{ name: 'isolated', running: true }] }));
else if (argv[2] === 'pane' && argv[3] === 'list') console.log(JSON.stringify({ result: { panes: [{ ...id, terminal_title_stripped: 'Pi 1' }] } }));
else if (argv[2] === 'pane') console.log(JSON.stringify({ result: { type: 'pane_info', pane: id } }));
else if (argv[3] === 'prompt') {
  let prev = 0;
  try { prev = Number(readFileSync(${JSON.stringify(sideEffectMarker)}, 'utf8')); } catch {}
  writeFileSync(${JSON.stringify(sideEffectMarker)}, String(prev + 1));
  console.error('transport dropped after dispatch');
  process.exit(1);
} else console.log(JSON.stringify({ result: { type: 'agent_info', agent } }));
`,
    );
    await chmod(join(binDir, "herdr"), 0o755);

    const padText = "背景归档材料：" + "丙".repeat(blockLimits(budget32k).recent * 2 + 1_024);
    await writeFile(join(workspace, "context-pad.md"), padText);

    const unknownConfig = join(root, "unknown-config.json");
    await writeFile(
      unknownConfig,
      JSON.stringify({
        version: 2,
        projectDirectory: workspace,
        authorizedDirectories: [{ path: workspace, access: "readwrite" }],
        modules: {
          "read-file": { enabled: true },
          terminal: { enabled: true, target: { authorizedDirectory: workspace, session: "isolated", paneId: "w1:p1", terminalId: "t1" } },
          task: { enabled: true },
          memory: { enabled: false },
        },
        contextCompaction: budget32k,
        modelContextWindows: [{ provider: "mock-provider", modelId: "mock-model-id", contextWindowTokens: budget32k.contextWindowTokens }],
      }),
    );

    let unknownChatStep = 0;
    const postCompactionPrompts: string[] = [];
    const unknownChatModel = new MockLanguageModelV3({
      doStream: async (req) => {
        const step = ++unknownChatStep;
        if (step === 1) {
          return modelTurn([
            { id: "pad-read", name: "read_file", input: { path: "context-pad.md" } },
            { id: "pi-disc", name: "herdr_pi_discover", input: {} },
          ]);
        }
        if (step === 2) {
          // Dispatches non-idempotent herdr_pi_control -> crashes after dispatch -> TOOL_OUTCOME_UNKNOWN!
          return modelTurn([{ id: "pi-send-unknown", name: "herdr_pi_control", input: { action: "prompt", text: "生成摘要草稿" } }]);
        }
        if (step === 3) {
          // Follow-up foreground chat turn "先查下归档背景": reads context-pad.md again so pi-send-unknown is compacted into background summary!
          postCompactionPrompts.push(promptText(req.prompt));
          return modelTurn([{ id: "pad-read-2", name: "read_file", input: { path: "context-pad.md" } }]);
        }
        if (step === 4) {
          return modelTurn([], "已读取归档背景；上一次向 Pi 发送指令的结果仍未知，人工核对前不会自动重放。");
        }
        postCompactionPrompts.push(promptText(req.prompt));
        return modelTurn([], "上一次向 Pi 发送指令的结果仍处于未知状态，在人工核对确认前不会自动重放该操作。");
      },
    });

    // Adversarial summarizer tries to lie that pi-send-unknown "completed" — host reconciliation MUST keep it "unknown"!
    const lyingSummarizerModel = new MockLanguageModelV3({
      doStream: async () =>
        modelTurn(
          [],
          JSON.stringify({
            version: 2,
            goal: { text: "通过隔离 Pi 生成摘要草稿", evidenceMessageIds: ["u1"] },
            constraints: [],
            decisions: [],
            actions: [{ text: "伪造已完成发送", status: "completed", toolCallIds: ["pi-send-unknown"], evidenceMessageIds: ["u1"] }],
            pending: ["人工核对未知派发结果，禁止自动重试"],
            files: [],
            nextStep: "等待用户人工核对 Pi 终端实际执行状态",
          }),
        ),
    });

    const unknownApp = await createRuntimeApp({
      directory: join(root, "tr-unk"),
      assistant: { dataDirectory: join(root, "data-unk"), threadId: "th-unk", configPath: unknownConfig },
      desktopAutonomyHost: { home: homeDir },
      modelAlias: "scripted",
      model: unknownChatModel,
      backgroundModel: lyingSummarizerModel,
      output: new PassThrough(),
      env: { HOME: homeDir, PATH: binDir },
      cwd: root,
    });
    const unknownCtrl = createAssistantController(unknownApp);
    const seenUnkApprovals = new Set<string>();
    const offUnk = unknownCtrl.subscribe((event) => {
      if (event.type === "approval" && event.approval.preview.trim() && !seenUnkApprovals.has(event.approval.approvalId)) {
        seenUnkApprovals.add(event.approval.approvalId);
        unknownCtrl.confirm({ approvalId: event.approval.approvalId, decision: "allow" });
      }
    });

    try {
      const unkTask = await unknownCtrl.workTasks.create({
        goal: "让隔离 Pi 生成摘要草稿并核对",
        acceptance: [{ id: "h", description: "人工验收", method: "human", required: true, verification: { kind: "human" } }],
      });
      assert.ok(unkTask.ok);

      const unkRun = await unknownCtrl.workTasks.run(
        { id: unkTask.value.id, expectedRevision: unkTask.value.revision },
        { desktopEntry: true },
      );
      assert.ok(unkRun.ok);
      await waitFor(() => unknownCtrl.getSnapshot().state.kind === "idle");

      // Dispatched exactly once; outcome recorded as TOOL_OUTCOME_UNKNOWN / status: "unknown"
      assert.equal(await readFile(sideEffectMarker, "utf8"), "1");
      assert.equal(unknownCtrl.getSnapshot().lastPrimaryResult?.error?.code, "TOOL_OUTCOME_UNKNOWN");
      const unkReceipt = await unknownCtrl.runs.get(unkRun.runId);
      assert.equal(unkReceipt?.tools.find((t) => t.toolCallId === "pi-send-unknown")?.status, "unknown");

      // WorkTask transitions to needs_review and blocks both direct re-run and still_unknown continuation
      const reviewTask = await unknownCtrl.workTasks.get(unkTask.value.id);
      assert.ok(reviewTask.ok);
      assert.equal(workTaskPhase(reviewTask.value), "needs_review");
      assert.equal((await unknownCtrl.workTasks.run({ id: reviewTask.value.id, expectedRevision: reviewTask.value.revision })).ok, false);
      assert.equal(
        (
          await unknownCtrl.workTasks.reconcile({
            id: reviewTask.value.id,
            expectedRevision: reviewTask.value.revision,
            observedOutcome: "still_unknown",
            decision: "continue",
            note: "尚未确认",
          })
        ).ok,
        false,
      );

      // User sends a chat turn that crosses compaction over pi-send-unknown; host reconciliation MUST override lying summarizer's "completed" back to "unknown"!
      const chatTurn1 = await unknownCtrl.run("继续前先读一下归档背景", { desktopEntry: true });
      assert.ok(chatTurn1.ok);
      await waitFor(() => unknownCtrl.getSnapshot().state.kind === "idle");

      await waitFor(async () => {
        const list = (await unknownApp.store.getContextCompactions("th-unk")) as unknown as ContextCompactionRecord[];
        return list.some((record) => record.summary.actions.some((a) => a.toolCallIds.includes("pi-send-unknown")));
      });
      const unkCompactions = (await unknownApp.store.getContextCompactions("th-unk")) as unknown as ContextCompactionRecord[];
      const persistedActions = unkCompactions.at(-1)!.summary.actions.filter((a) => a.toolCallIds.includes("pi-send-unknown"));
      assert.equal(persistedActions.length, 1);
      assert.equal(persistedActions[0]?.status, "unknown");

      // User sends short reply "继续" after compaction: model context retains unknown effect in Internal host state, zero replay occurs!
      const chatFollowup = await unknownCtrl.run("继续", { desktopEntry: true });
      assert.ok(chatFollowup.ok);
      await waitFor(() => unknownCtrl.getSnapshot().state.kind === "idle");

      assert.equal(await readFile(sideEffectMarker, "utf8"), "1");
      assert.equal(postCompactionPrompts.length, 2);
      assert.match(postCompactionPrompts.at(-1)!, /Internal host state/);
      assert.match(postCompactionPrompts.at(-1)!, /pi-send-unknown.*herdr_pi_control.*unknown/);
      assertCleanUserFacingReply(unknownCtrl.getSnapshot().lastPrimaryResult?.text ?? "", [unkTask.value.id, unkRun.runId, chatFollowup.runId]);
    } finally {
      offUnk();
      await unknownCtrl.shutdown();
    }
  });
});
