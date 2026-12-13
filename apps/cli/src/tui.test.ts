import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { describe, it } from "node:test";
import { simulateReadableStream, tool, type UIMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import {
  DefaultAgentRuntime, InMemoryAgentCatalog, InMemoryAgentStore,
  type AgentEvent, type BeforeToolExecute, type MessageStore, type RunHandle, type RunRequest, type RunResult,
} from "@serika/core";
import { AiSdkAgentLoop, InMemoryModelRegistry, ToolRegistry, type RegisteredTool } from "@serika/ai-sdk-adapter";
import { createDemoModel } from "@serika/assistant";
import {
  AUTO_CONSOLIDATION_SOURCE, builtinToolPermissions, createCheckpointModule, createCheckpointStore,
  createModuleHost, createReadFileModule, createTestDirectoryAccess, createToolConfirmation, createWriteFileTool,
  type CheckpointDraft, type ReadFileResult, type RunAuthorization,
} from "@serika/assistant/testing";
import { runTui } from "./tui.js";

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  return { promise: new Promise<T>((res, rej) => { resolve = res; reject = rej; }), resolve, reject };
}

function moduleConfirmation(
  output: Writable,
  { shellSandboxMode, ...options }: Parameters<typeof createToolConfirmation>[1] & { shellSandboxMode?: "none" | "host" | "docker" } = {},
) {
  return createToolConfirmation(output, {
    toolPermissions: builtinToolPermissions({ shell: shellSandboxMode === "docker" ? "docker" : "host" }),
    ...options,
  });
}

function outputBuffer(): Writable & { text(): string } {
  const chunks: string[] = [];
  const out = new Writable({ write(chunk, _enc, cb) { chunks.push(String(chunk)); cb(); } }) as Writable & { text(): string };
  out.text = () => chunks.join("");
  return out;
}

const ttyInput = () => Object.assign(new PassThrough(), { isTTY: true as const });
const ttyOutput = () => Object.assign(outputBuffer(), { isTTY: true as const });
const pressCtrlC = (input: PassThrough) => input.emit("keypress", "", { name: "c", ctrl: true, sequence: "\u0003" });
const nextTurn = () => new Promise<void>((r) => setImmediate(r));
const message = (id: string, role: UIMessage["role"], text: string): UIMessage => ({ id, role, parts: [{ type: "text", text }] });

async function waitFor(cond: () => boolean): Promise<void> {
  const deadline = Date.now() + 1_500;
  while (!cond()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for test condition");
    await new Promise<void>((r) => setTimeout(r, 0));
  }
}

function asyncQueue<T>() {
  const values: T[] = [];
  let closed = false;
  let waiter: ((r: IteratorResult<T>) => void) | undefined;
  return {
    next: (): Promise<IteratorResult<T>> =>
      values.length > 0
        ? Promise.resolve({ done: false, value: values.shift()! })
        : closed
          ? Promise.resolve({ done: true, value: undefined })
          : new Promise((r) => { waiter = r; }),
    [Symbol.asyncIterator]() { return this; },
    push(value: T) {
      if (waiter) { const w = waiter; waiter = undefined; w({ done: false, value }); }
      else values.push(value);
    },
    close() {
      closed = true;
      if (waiter) { const w = waiter; waiter = undefined; w({ done: true, value: undefined }); }
    },
  };
}

const completedResult = (runId: string, threadId: string, text: string): RunResult => ({ runId, threadId, status: "completed", text, steps: 1, usage: {} });
const cancelledResult = (runId: string, threadId: string): RunResult => ({
  runId, threadId, status: "cancelled", text: "", steps: 0, usage: {},
  error: { code: "RUN_CANCELLED", message: "Agent run was cancelled", retryable: false, phase: "runtime" },
});
const failedResult = (runId: string, threadId: string): RunResult => ({
  runId, threadId, status: "failed", text: "", steps: 1, usage: {},
  error: { code: "MODEL_BAD_RESPONSE", message: "Model stream returned an error", retryable: false, phase: "model" },
});

const makeEvent = <T extends AgentEvent["type"]>(runId: string, threadId: string, sequence: number, type: T, data: Extract<AgentEvent, { type: T }>["data"]): AgentEvent =>
  ({ id: `${runId}-${sequence}`, type, occurredAt: new Date(0).toISOString(), runId, threadId, sequence, data }) as AgentEvent;

const handleFor = (opts: { runId: string; threadId: string; events: AsyncIterable<AgentEvent>; result: Promise<RunResult>; cancel?: (r?: string) => Promise<void> }): RunHandle => ({
  runId: opts.runId, events: opts.events, result: opts.result, cancel: opts.cancel ?? (async () => undefined),
});

function testRuntime(handles: RunHandle[]) {
  const requests: RunRequest[] = [];
  return {
    requests,
    runtime: {
      async run<TContext>(req: RunRequest<TContext>): Promise<RunHandle> {
        requests.push(req as RunRequest);
        const h = handles.shift();
        if (!h) throw new Error("Unexpected run request");
        return h;
      },
    },
  };
}

const tuiOptions = { threadId: "thread-1", agentId: "calculator", generateId: () => "new-user-id" };
const emptyStore: Pick<MessageStore, "getMessages"> = { getMessages: async () => [] };
const modelUsage = { inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 8, text: 8, reasoning: undefined } };

function streamReply(chunks: Record<string, unknown>[], finishReason: "stop" | "tool-calls") {
  return {
    stream: simulateReadableStream({
      chunks: [{ type: "stream-start" as const, warnings: [] }, ...(chunks as never[]), { type: "finish" as const, finishReason: { unified: finishReason, raw: undefined }, usage: modelUsage }],
    }),
  };
}

const textReply = (text: string) => streamReply([{ type: "text-start", id: "a" }, { type: "text-delta", id: "a", delta: text }, { type: "text-end", id: "a" }], "stop");
const callReply = (toolCallId: string, toolName: string, input: unknown) =>
  streamReply([{ type: "tool-call", toolCallId, toolName, input: JSON.stringify(input) }], "tool-calls");

function currentTurnToolResults(prompt: unknown): Record<string, unknown>[] {
  if (!Array.isArray(prompt)) return [];
  let lastUser = -1;
  for (let i = prompt.length - 1; i >= 0; i--) if (prompt[i]?.role === "user") { lastUser = i; break; }
  return (lastUser === -1 ? [] : prompt.slice(lastUser + 1))
    .filter((m) => m?.role === "tool" && Array.isArray(m.content))
    .flatMap((m) => m.content.filter((p: { type?: string }) => p?.type === "tool-result"));
}

class CountingStore extends InMemoryAgentStore {
  saveCount = 0;
  override async save(threadId: string, messages: UIMessage[]) { this.saveCount++; await super.save(threadId, messages); }
}

function createConfirmationRuntime(output: Writable, totalTimeoutMs = 5_000) {
  const confirmation = moduleConfirmation(output);
  const store = new CountingStore();
  const executeCount = { value: 0 };
  const add = tool({
    description: "Add two numbers",
    inputSchema: z.object({ left: z.number(), right: z.number() }),
    outputSchema: z.object({ value: z.number() }),
    execute: async ({ left, right }) => { executeCount.value++; return { value: left + right }; },
  });
  const runtime = new DefaultAgentRuntime({
    catalog: new InMemoryAgentCatalog([{ id: "calculator", version: "1", instructions: "Use add.", model: "mock", tools: ["add"], limits: { maxSteps: 4, totalTimeoutMs, stepTimeoutMs: 1_000 } }]),
    loop: new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ mock: createDemoModel() }),
      tools: new ToolRegistry([{ metadata: { name: "add", version: "1", risk: "read", timeoutMs: 1_000, idempotent: true }, tool: add }]),
    }),
    beforeToolExecute: confirmation.beforeToolExecute,
    store,
  });
  return { runtime, store, confirmation, executeCount };
}

function toolInput(toolName: string, signal: AbortSignal, input: unknown = { value: 1 }, definitionId = "test"): Parameters<BeforeToolExecute>[0] {
  return {
    toolName, toolCallId: `${toolName}-call`, input, signal,
    definition: { id: definitionId, version: "1", instructions: "", model: "mock", tools: [toolName], limits: { maxSteps: 1, totalTimeoutMs: 1_000, stepTimeoutMs: 1_000 } },
  };
}

describe("runTui rendering, lifecycle, and slash commands", () => {
  it("renders history + startup Home before prompt, tolerates Home errors, streams deltas without duplicate reprint, and rejects busy input", async () => {
    const in1 = ttyInput(), out1 = ttyOutput(), homeIn = deferred(), homeOut = deferred();
    const t1 = runTui({
      ...tuiOptions, runtime: testRuntime([]).runtime, input: in1, output: out1,
      store: { getMessages: async () => [message("u0", "user", "old question")] },
      async renderHome() { out1.write("Home start\n"); homeIn.resolve(); await homeOut.promise; out1.write("Home end\n"); },
    });
    await homeIn.promise;
    assert.match(out1.text(), /old question\n\nHome start\n/);
    assert.equal(out1.text().includes("> "), false);
    homeOut.resolve();
    await waitFor(() => out1.text().includes("> "));
    assert.ok(out1.text().indexOf("Home end") < out1.text().indexOf("> "));
    in1.end();
    await t1;

    const inErr = ttyInput(), outErr = ttyOutput();
    const tErr = runTui({
      ...tuiOptions, runtime: testRuntime([]).runtime, store: emptyStore, input: inErr, output: outErr,
      async renderHome() { throw new Error("checkpoint unavailable"); },
    });
    await waitFor(() => outErr.text().includes("> "));
    assert.match(outErr.text(), /\[home\] Failed: Error: checkpoint unavailable/);
    inErr.end();
    await tErr;

    const in2 = new PassThrough(), out2 = outputBuffer(), evClosed = asyncQueue<AgentEvent>();
    evClosed.close();
    const rt2 = testRuntime([handleFor({ runId: "r1", threadId: "thread-1", events: evClosed, result: Promise.resolve(completedResult("r1", "thread-1", "answer from result")) })]);
    const store2: Pick<MessageStore, "getMessages"> = {
      getMessages: async () => [
        message("old-u", "user", "old user message"),
        { id: "old-a", role: "assistant", parts: [{ type: "text", text: "old assistant answer" }, { type: "dynamic-tool", toolName: "add", toolCallId: "c1", state: "output-available", input: {}, output: { value: 42 } }] },
        { id: "old-auto", role: "user", metadata: { source: AUTO_CONSOLIDATION_SOURCE }, parts: [{ type: "text", text: "自动整理请求" }] },
      ],
    };
    in2.end("new prompt\n");
    await runTui({ ...tuiOptions, runtime: rt2.runtime, store: store2, input: in2, output: out2 });
    assert.equal(rt2.requests.length, 1);
    assert.equal(rt2.requests[0]?.messages.length, 1);
    assert.equal(typeof (rt2.requests[0]?.messages[0]?.metadata as Record<string, unknown>).sentAt, "string");
    assert.match(out2.text(), /old user message[\s\S]*\[tool add\] \{"value":42\}[\s\S]*auto-consolidation: 自动整理请求[\s\S]*answer from result/);

    const in3 = new PassThrough(), out3 = outputBuffer(), ev3 = asyncQueue<AgentEvent>(), res3 = deferred<RunResult>();
    const rt3 = testRuntime([
      handleFor({ runId: "r1", threadId: "thread-1", events: ev3, result: res3.promise }),
      handleFor({ runId: "r2", threadId: "thread-1", events: evClosed, result: Promise.resolve(completedResult("r2", "thread-1", "second result")) }),
    ]);
    const t3 = runTui({ ...tuiOptions, runtime: rt3.runtime, store: emptyStore, input: in3, output: out3 });
    await nextTurn();
    in3.write("first\n");
    await waitFor(() => rt3.requests.length === 1);
    ev3.push(makeEvent("r1", "thread-1", 1, "message.delta", { text: "partial stream" }));
    ev3.push(makeEvent("r1", "thread-1", 2, "run.completed", { text: "final answer", steps: 1, usage: {} }));
    ev3.close();
    in3.write("queued\n");
    await waitFor(() => out3.text().includes("Busy: wait for the current run to finish."));
    res3.resolve(completedResult("r1", "thread-1", "final answer"));
    await waitFor(() => out3.text().includes("partial stream"));
    await nextTurn();
    in3.write("third\n");
    await waitFor(() => out3.text().includes("second result"));
    in3.end();
    await t3;
    assert.equal(out3.text().includes("final answer"), false);

    const inRej = new PassThrough(), outRej = outputBuffer();
    inRej.end("fourth\n");
    await runTui({
      ...tuiOptions, store: emptyStore, input: inRej, output: outRej,
      runtime: { run: async () => handleFor({ runId: "r3", threadId: "thread-1", events: evClosed, result: Promise.reject(new Error("finalization unavailable")) }) },
    });
    assert.match(outRej.text(), /Run could not finish: Error: finalization unavailable/);
    assert.doesNotMatch(outRej.text(), /Run could not start/);
  });

  it("formats post-failure/cancellation receipts for completed actions, retries, and TOOL_OUTCOME_UNKNOWN while omitting failed/completed-run receipts", async () => {
    const runWithEvents = async (pushEvents: (q: ReturnType<typeof asyncQueue<AgentEvent>>) => void, result: RunResult) => {
      const input = new PassThrough(), output = outputBuffer(), events = asyncQueue<AgentEvent>();
      const rt = testRuntime([handleFor({ runId: "r1", threadId: "t1", events, result: Promise.resolve(result) })]);
      const tui = runTui({ ...tuiOptions, runtime: rt.runtime, store: emptyStore, input, output });
      await nextTurn();
      input.write("go\n");
      await waitFor(() => rt.requests.length === 1);
      pushEvents(events);
      events.close();
      input.end();
      await tui;
      return output.text();
    };

    const richFailed = await runWithEvents((q) => {
      q.push(makeEvent("r1", "t1", 1, "model.retry.scheduled", { stepNumber: 1, nextAttempt: 2, maxAttempts: 3, delayMs: 250, error: { code: "MODEL_UNAVAILABLE", message: "temp", retryable: true, phase: "model" } }));
      q.push(makeEvent("r1", "t1", 2, "tool.call.completed", { toolCallId: "c1", toolName: "checkpoint_save", output: { ok: true, checkpoint: { id: "cp-7", version: 3, status: "paused" } } }));
      q.push(makeEvent("r1", "t1", 3, "tool.call.completed", { toolCallId: "c2", toolName: "edit_file", output: { ok: true, path: "notes/today.md", bytes: 17 } }));
      q.push(makeEvent("r1", "t1", 4, "tool.call.completed", { toolCallId: "c3", toolName: "pomodoro_start", output: { outcome: "started", status: { state: "running", durationMinutes: 25, endsAt: "2026-09-15T01:25:00.000Z" } } }));
      q.push(makeEvent("r1", "t1", 5, "tool.call.completed", { toolCallId: "c4", toolName: "task_create", output: { ok: true, value: { id: "task-1", runAt: "2026-09-15T02:00:00.000Z", prompt: "提醒我喝水" } } }));
      q.push(makeEvent("r1", "t1", 6, "tool.call.completed", { toolCallId: "c5", toolName: "task_reschedule", output: { ok: true, value: { id: "task-1", runAt: "2026-09-15T07:00:00.000Z" } } }));
      q.push(makeEvent("r1", "t1", 7, "tool.call.completed", { toolCallId: "c6", toolName: "memory_add", output: { ok: true, entry: { id: "mem-1", revision: 2 } } }));
      q.push(makeEvent("r1", "t1", 8, "tool.call.completed", { toolCallId: "c7", toolName: "memory_update", output: { ok: true, entry: { id: "mem-1", revision: 3 } } }));
      q.push(makeEvent("r1", "t1", 9, "tool.call.completed", { toolCallId: "c8", toolName: "memory_apply_candidate", output: { ok: true, value: { memoryId: "mem-2", memoryRevision: 1 } } }));
      q.push(makeEvent("r1", "t1", 10, "tool.call.requested", { toolCallId: "c9", toolName: "edit_file", input: { path: "notes/report.md" } }));
      q.push(makeEvent("r1", "t1", 11, "tool.call.failed", { toolCallId: "c9", toolName: "edit_file", error: { code: "TOOL_OUTCOME_UNKNOWN", message: "edit_file outcome is unknown after timeout", retryable: false, phase: "tool" } }));
    }, failedResult("r1", "t1"));

    for (const pattern of [
      /\[model retry 2\/3 in 250ms: MODEL_UNAVAILABLE\]/,
      /- checkpoint_save: 已保存工作进度 cp-7，版本 3，状态 paused/,
      /- edit_file: notes\/today\.md \(17 bytes\)/,
      /- pomodoro_start: 已启动 25 分钟番茄钟，预计 2026-09-15T01:25:00\.000Z 结束。/,
      /- task_create: 已创建任务 task-1，执行时间 2026-09-15T02:00:00\.000Z，内容：提醒我喝水/,
      /- task_reschedule: 已改期任务 task-1，新执行时间 2026-09-15T07:00:00\.000Z/,
      /- memory_add: 已保存记忆 mem-1，版本 2/,
      /- memory_update: 已更新记忆 mem-1，版本 3/,
      /- memory_apply_candidate: 已保存记忆 mem-2，版本 1/,
      /结果不确定，重试前请先核查：\n- edit_file \(path=notes\/report\.md\): edit_file outcome is unknown after timeout\n本次 Run 不会自动重试该操作。/,
    ]) assert.match(richFailed, pattern);

    const cancelledOut = await runWithEvents((q) => {
      q.push(makeEvent("r1", "t1", 1, "tool.call.completed", { toolCallId: "c1", toolName: "task_reschedule", output: { ok: true, value: { id: "task-1", runAt: "2026-09-15T07:00:00.000Z" } } }));
    }, cancelledResult("r1", "t1"));
    assert.match(cancelledOut, /已改期任务 task-1/);

    const rejectedToolsOut = await runWithEvents((q) => {
      for (const [i, name] of (["checkpoint_save", "task_create", "task_reschedule", "memory_add"] as const).entries()) {
        q.push(makeEvent("r1", "t1", i + 1, "tool.call.completed", { toolCallId: `c${i}`, toolName: name, output: { ok: false } }));
      }
    }, failedResult("r1", "t1"));
    assert.doesNotMatch(rejectedToolsOut, /已完成的操作/);

    const completedRunOut = await runWithEvents((q) => {
      q.push(makeEvent("r1", "t1", 1, "tool.call.completed", { toolCallId: "c1", toolName: "memory_add", output: { ok: true, entry: { id: "mem-1", revision: 1 } } }));
      q.push(makeEvent("r1", "t1", 2, "message.delta", { text: "已记住。" }));
    }, completedResult("r1", "t1", "已记住。"));
    assert.match(completedRunOut, /已记住。/);
    assert.doesNotMatch(completedRunOut, /已完成的操作/);
  });

  it("handles Ctrl+C (idle/starting/running/resume), slash commands, notification redraws, and confirmation line priority", async () => {
    const idleIn = ttyInput(), idleRt = testRuntime([]);
    const idleTui = runTui({ ...tuiOptions, runtime: idleRt.runtime, store: emptyStore, input: idleIn, output: ttyOutput() });
    await nextTurn();
    pressCtrlC(idleIn);
    await idleTui;
    assert.equal(idleRt.requests.length, 0);

    const startIn = ttyInput(), startOut = ttyOutput(), startHandleGate = deferred<RunHandle>();
    const cancelReasons: (string | undefined)[] = [], cmdCalls: string[] = [];
    const evClosed = asyncQueue<AgentEvent>();
    evClosed.close();
    const startTui = runTui({
      ...tuiOptions, store: emptyStore, input: startIn, output: startOut,
      runtime: { run: async () => startHandleGate.promise },
      commands: new Map([["workspace", { execute: (a) => { cmdCalls.push(a); } }]]),
    });
    await nextTurn();
    startIn.write("starting prompt\n");
    await nextTurn();
    startIn.write("/workspace\n");
    await waitFor(() => startOut.text().includes("Busy: wait for the current run to finish."));
    assert.deepEqual(cmdCalls, []);
    pressCtrlC(startIn);
    startHandleGate.resolve(handleFor({
      runId: "r-start", threadId: "thread-1", events: evClosed,
      result: Promise.resolve(cancelledResult("r-start", "thread-1")),
      cancel: async (r) => { cancelReasons.push(r); },
    }));
    await waitFor(() => startOut.text().includes("Run cancelled"));
    assert.deepEqual(cancelReasons, ["user_interrupt"]);
    startIn.end();
    await startTui;

    const cmdIn = ttyInput(), cmdOut = ttyOutput(), cmdGate = deferred();
    const argsSeen: string[] = [], intercepted: string[] = [];
    let redraw: (() => void) | undefined, confirmIntercept = false;
    const baseConf = moduleConfirmation(outputBuffer());
    const cmdRt = testRuntime([handleFor({ runId: "r1", threadId: "thread-1", events: evClosed, result: Promise.resolve(completedResult("r1", "thread-1", "done")) })]);
    const cmdTui = runTui({
      ...tuiOptions, runtime: cmdRt.runtime, store: emptyStore, input: cmdIn, output: cmdOut,
      registerNotificationRedraw: (cb) => { redraw = cb; },
      toolConfirmation: {
        ...baseConf,
        beforeToolExecute: async () => ({ allow: true }),
        handleLine: (line) => (confirmIntercept ? (intercepted.push(line), true) : false),
      },
      commands: new Map([["workspace", { execute: async (v) => { argsSeen.push(v); await cmdGate.promise; cmdOut.write("\n[ws] ok\n"); } }]]),
    });
    await waitFor(() => redraw !== undefined);
    const promptsBefore = (cmdOut.text().match(/> /g) ?? []).length;
    redraw!();
    assert.equal((cmdOut.text().match(/> /g) ?? []).length, promptsBefore + 1);

    cmdIn.write("  /workspace   one  two  \n/\n/unknown\nhello\n");
    await waitFor(() => argsSeen.length === 1);
    assert.deepEqual(argsSeen, ["one  two"]);
    assert.equal(cmdRt.requests.length, 0);
    cmdGate.resolve();
    await waitFor(() => cmdOut.text().includes("Unknown command: /unknown") && cmdRt.requests.length === 1);
    assert.ok(cmdOut.text().indexOf("[ws] ok") < cmdOut.text().lastIndexOf("> "));

    confirmIntercept = true;
    cmdIn.write("/workspace intercepted\n");
    await waitFor(() => intercepted.length === 1);
    assert.equal(argsSeen.length, 1);
    cmdIn.end();
    await cmdTui;

    const resIn = ttyInput(), resOut = ttyOutput(), inspectSig = deferred<AbortSignal>(), inspectGate = deferred();
    let pendingObs = false, endCalls = 0, shouldAllowInspect = false;
    const resTui = runTui({
      ...tuiOptions, store: emptyStore, input: resIn, output: resOut,
      runtime: { run: async () => { throw new Error("startup failed"); } },
      resume: {
        async inspect(sig) {
          if (shouldAllowInspect) { pendingObs = true; return "consistent"; }
          inspectSig.resolve(sig);
          await inspectGate.promise;
          pendingObs = true;
          return "hidden";
        },
        clear() { pendingObs = false; },
        beginRun() { pendingObs = false; },
        endRun() { endCalls++; },
      },
    });
    await nextTurn();
    resIn.write("/resume\nqueued\n");
    const sig = await inspectSig.promise;
    await waitFor(() => resOut.text().includes("Busy: Git inspection is in progress."));
    pressCtrlC(resIn);
    await waitFor(() => sig.aborted);
    inspectGate.resolve();
    await waitFor(() => resOut.text().includes("[resume] Cancelled."));
    assert.equal(pendingObs, false);

    shouldAllowInspect = true;
    resIn.write("/resume\nprompt\n");
    await waitFor(() => resOut.text().includes("Run could not start: Error: startup failed"));
    assert.equal(endCalls, 1);
    resIn.end();
    await resTui;
  });
});

describe("createToolConfirmation & runTui end-to-end confirmation", () => {
  it("enforces preview readiness, replacement race safety, observer isolation, tool prompt formatting, and single-pending state", async () => {
    const delayed = deferred<string>();
    const c1 = moduleConfirmation(outputBuffer(), { generateId: () => "d1", prompt: () => delayed.promise });
    const p1 = Promise.resolve(c1.beforeToolExecute(toolInput("task_reschedule", new AbortController().signal, { id: "t1" })));
    assert.equal(c1.resolveApproval({ approvalId: "d1", decision: "allow" }), false);
    delayed.resolve("preview\nAllow? [y/n] ");
    await Promise.resolve();
    assert.equal(c1.resolveApproval({ approvalId: "d1", decision: "allow" }), true);
    assert.deepEqual(await p1, { allow: true });

    const cBlank = moduleConfirmation(outputBuffer(), { generateId: () => "b1", prompt: () => " \n " });
    const pBlank = Promise.resolve(cBlank.beforeToolExecute(toolInput("write_file", new AbortController().signal, { path: "a", content: "x" })));
    assert.equal(cBlank.resolveApproval({ approvalId: "b1", decision: "allow" }), false);
    assert.equal(cBlank.resolveApproval({ approvalId: "b1", decision: "deny" }), true);
    assert.equal((await pBlank).allow, false);

    const oldPrev = deferred<string>();
    let seq = 0;
    const cRace = moduleConfirmation(outputBuffer(), { generateId: () => `race-${++seq}`, prompt: () => (seq === 1 ? oldPrev.promise : "新操作\nAllow? [y/n] ") });
    const oldAc = new AbortController();
    const firstRace = Promise.resolve(cRace.beforeToolExecute(toolInput("write_file", oldAc.signal)));
    oldAc.abort("cancelled");
    await assert.rejects(firstRace, (e) => e === "cancelled");
    const secondRace = Promise.resolve(cRace.beforeToolExecute(toolInput("write_file", new AbortController().signal)));
    oldPrev.resolve("旧操作迟到");
    await Promise.resolve();
    assert.equal(cRace.getPending()?.approvalId, "race-2");
    assert.equal(cRace.resolveApproval({ approvalId: "race-1", decision: "allow" }), false);
    assert.equal(cRace.resolveApproval({ approvalId: "race-2", decision: "deny" }), true);
    assert.equal((await secondRace).allow, false);

    const obsOut = outputBuffer(), obsChanges: Array<string | undefined> = [];
    const cObs = moduleConfirmation(obsOut, { onPendingChange: () => { throw new Error("ui error"); } });
    cObs.subscribePending(() => { throw new Error("listener error"); });
    cObs.subscribePending((p) => { obsChanges.push(p?.approvalId); });
    const acObs = new AbortController();
    const pObs = Promise.resolve(cObs.beforeToolExecute(toolInput("add", acObs.signal)));
    assert.throws(() => cObs.beforeToolExecute(toolInput("other", new AbortController().signal)), /already pending/);
    assert.equal(cObs.handleLine("maybe"), true);
    assert.match(obsOut.text(), /Please enter y or n/);
    acObs.abort("stopped");
    await assert.rejects(pObs, (e) => e === "stopped");
    assert.equal(cObs.handleLine("y"), false);
    assert.equal(obsChanges.at(-1), undefined);

    const cPom = moduleConfirmation(outputBuffer());
    for (const t of ["pomodoro_start", "pomodoro_status", "pomodoro_cancel"]) {
      assert.deepEqual(await cPom.beforeToolExecute(toolInput(t, new AbortController().signal)), { allow: true });
    }
    const pomAc = new AbortController();
    pomAc.abort(new Error("cancelled"));
    await assert.rejects(Promise.resolve(cPom.beforeToolExecute(toolInput("pomodoro_start", pomAc.signal))), /cancelled/);

    const checkPrompt = async (opts: Parameters<typeof moduleConfirmation>[1], toolName: string, input: unknown, patterns: RegExp[], defId = "test") => {
      const out = outputBuffer(), conf = moduleConfirmation(out, opts);
      const pending = conf.beforeToolExecute(toolInput(toolName, new AbortController().signal, input, defId));
      await Promise.resolve();
      for (const pat of patterns) assert.match(out.text(), pat);
      assert.equal(conf.handleLine("n"), true);
      assert.equal((await pending).allow, false);
    };

    await checkPrompt({}, "read_file", { path: "docs/usage.md" }, [/Tool: read_file/, /Path: "docs\/usage\.md"/, /model context/, /committed transcript/]);
    await checkPrompt({}, "shell_exec", { command: "pnpm test", cwd: "packages/core" }, [/Command: "pnpm test"/, /Cwd: "packages\/core"/, /not an operating-system sandbox/]);
    await checkPrompt({ shellSandboxMode: "docker" }, "shell_exec", { command: "pwd", cwd: "src" }, [/Docker sandbox/, /network none; root filesystem read-only/]);
    await checkPrompt({}, "write_file", { path: "notes/escape\n.txt", content: "hello\u001b[2J" }, [/Path: "notes\/escape\\n\.txt"/, /Content: "hello\\u001b\[2J"/]);
    await checkPrompt({}, "edit_file", { path: "notes.txt", oldText: "a\n", newText: "b\n" }, [/Old text: "a\\n"/, /New text: "b\\n"/]);
    await checkPrompt({}, "memory_prepare_consolidation", {}, [/Allow this call\? \[y\/n\]/]);
    await checkPrompt({}, "memory_add", {}, [/Allow this call\? \[y\/n\]/], "memory-consolidator");
    await checkPrompt({ directory: "/workspace", persistentAuthorizations: [{ tools: ["read_file", "write_file"], allowedPaths: ["."], lifetime: "run" }] }, "checkpoint_save", { expectedVersion: 1 }, [/Tool: checkpoint_save/, /Allow this call\? \[y\/n\]/]);
  });

  it("integrates runTui confirmation with y, n, Ctrl+C, stdin close, Run-budget pause, multi-call steps, and workspace read/write/checkpoint tools", async () => {
    const input = ttyInput(), output = ttyOutput();
    const { runtime, store, confirmation, executeCount } = createConfirmationRuntime(output, 120);
    const tui = runTui({ ...tuiOptions, runtime, store, input, output, toolConfirmation: confirmation });
    await nextTurn();
    input.write("What is 20 + 22?\n");
    await waitFor(() => output.text().includes("Allow this call? [y/n]"));
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(output.text().includes("Run timed_out"), false);
    input.write("y\n");
    await waitFor(() => store.saveCount === 1);
    assert.equal(executeCount.value, 1);

    input.write("Second calculation\n");
    await waitFor(() => (output.text().match(/Allow this call\? \[y\/n\]/g) ?? []).length === 2);
    input.write("n\n");
    await waitFor(() => store.saveCount === 2);
    assert.equal(executeCount.value, 1);

    input.write("Third calculation\n");
    await waitFor(() => (output.text().match(/Allow this call\? \[y\/n\]/g) ?? []).length === 3);
    pressCtrlC(input);
    await waitFor(() => output.text().includes("Run cancelled"));
    assert.equal(store.saveCount, 2);
    input.end();
    await tui;

    const eofIn = ttyInput(), eofOut = ttyOutput(), eofFix = createConfirmationRuntime(eofOut);
    const eofTui = runTui({ ...tuiOptions, runtime: eofFix.runtime, store: eofFix.store, input: eofIn, output: eofOut, toolConfirmation: eofFix.confirmation });
    await nextTurn();
    eofIn.write("What is 20 + 22?\n");
    await waitFor(() => eofOut.text().includes("Allow this call? [y/n]"));
    eofIn.end();
    await eofTui;
    assert.deepEqual({ execs: eofFix.executeCount.value, saves: eofFix.store.saveCount }, { execs: 0, saves: 0 });

    const workspace = await realpath(await mkdtemp(join(tmpdir(), "runloom-tui-ws-")));
    try {
      await writeFile(join(workspace, "notes.txt"), "hello from workspace");
      const draft: CheckpointDraft = {
        status: "active", goal: "Continue Serika", summary: "Verified progress.",
        completed: ["M5"], inProgress: ["TUI"], nextActions: ["Verify"], blockers: [], artifacts: [{ label: "Plan", path: "docs/m5-plan.md" }],
      };
      const checkpointStore = createCheckpointStore(join(workspace, ".runloom/checkpoint.json"), { generateId: () => "cp-1" });
      const wsOut = ttyOutput(), wsConf = moduleConfirmation(wsOut), wsStore = new CountingStore();
      const host = createModuleHost([createReadFileModule(createTestDirectoryAccess(workspace)), createCheckpointModule(checkpointStore, { threadId: "thread-1" })], { notify: (_id, msg) => wsOut.write(msg) });
      let readCount = 0;
      const rfTool = host.tools.find((t) => t.metadata.name === "read_file")!.tool;
      const origExec = rfTool.execute as unknown as (i: { path: string }, o: unknown) => Promise<ReadFileResult>;
      rfTool.execute = async (i, o) => { readCount++; return origExec(i, o); };
      const allTools: RegisteredTool[] = [
        ...host.tools,
        ...(host.tools.some((t) => t.metadata.name === "write_file")
          ? []
          : [{ metadata: { name: "write_file", version: "1", risk: "write" as const, timeoutMs: 1_000, idempotent: false }, tool: createWriteFileTool(createTestDirectoryAccess(workspace)) }]),
      ];
      let nextTool: "read" | "write" | "checkpoint" = "read";
      const wsModel = new MockLanguageModelV3({
        doStream: async ({ prompt }) => {
          const results = currentTurnToolResults(prompt);
          if (results.length > 0) {
            const out = results[0]?.output as { type?: string; value?: { content?: string } } | undefined;
            return textReply(out?.type === "error-text" ? "Denied." : out?.value?.content ? `File: ${out.value.content}` : "Saved.");
          }
          if (nextTool === "read") return callReply("c-r", "read_file", { path: "notes.txt" });
          if (nextTool === "write") return callReply("c-w", "write_file", { path: "created.txt", content: "created" });
          return callReply("c-cp", "checkpoint_save", { expectedVersion: null, draft });
        },
      });
      const wsRuntime = new DefaultAgentRuntime({
        catalog: new InMemoryAgentCatalog([{ id: "calculator", version: "1", instructions: "ws", model: "mock", tools: allTools.map((t) => t.metadata.name), limits: { maxSteps: 4, totalTimeoutMs: 5_000, stepTimeoutMs: 1_000 } }]),
        loop: new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ mock: wsModel }), tools: new ToolRegistry(allTools) }),
        beforeToolExecute: wsConf.beforeToolExecute,
        store: wsStore,
      });

      const wsIn = ttyInput();
      const wsTui = runTui({ ...tuiOptions, runtime: wsRuntime, store: wsStore, input: wsIn, output: wsOut, toolConfirmation: wsConf, commands: host.commands });
      await nextTurn();
      wsIn.write("/workspace\n");
      await waitFor(() => wsOut.text().includes(workspace));

      wsIn.write("read\n");
      await waitFor(() => wsOut.text().includes("Tool: read_file"));
      wsIn.write("y\n");
      await waitFor(() => wsOut.text().includes("File: hello from workspace") && wsStore.saveCount === 1);
      assert.equal(readCount, 1);

      nextTool = "write";
      wsIn.write("write denied\n");
      await waitFor(() => wsOut.text().includes("Tool: write_file"));
      wsIn.write("n\n");
      await waitFor(() => wsOut.text().includes("Denied.") && wsStore.saveCount === 2);
      await assert.rejects(readFile(join(workspace, "created.txt")), { code: "ENOENT" });

      nextTool = "checkpoint";
      wsIn.write("checkpoint\n");
      await waitFor(() => wsOut.text().includes("Expected current version: null"));
      wsIn.write("y\n");
      await waitFor(() => wsOut.text().includes("Saved.") && wsStore.saveCount === 3);
      const cp = await checkpointStore.getCurrent();
      assert.ok(cp.ok && cp.current?.version === 1);
      wsIn.end();
      await wsTui;
      host.dispose();
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });
});

describe("createToolConfirmation scoped, persistent, shell, and web authorizations", () => {
  const directory = "/tmp/runloom-auth-workspace";

  async function expectPromptAndAnswer(conf: ReturnType<typeof createToolConfirmation>, out: Writable & { text(): string }, toolName: string, input: unknown, answer: "y" | "n" = "n") {
    const beforeLen = out.text().length;
    const pending = conf.beforeToolExecute(toolInput(toolName, new AbortController().signal, input));
    await Promise.resolve();
    assert.match(out.text().slice(beforeLen), new RegExp(`Tool: ${toolName}`));
    assert.equal(conf.handleLine(answer), true);
    assert.equal((await pending).allow, answer === "y");
  }

  it("scopes run-level and persistent file authorizations to normalized paths and explicit tools", async () => {
    const out = outputBuffer(), conf = moduleConfirmation(out, { directory });
    conf.setPendingAuthorization({ tools: ["read_file"], allowedPaths: ["docs/"], lifetime: "run" });
    conf.beginRun();
    assert.deepEqual(await conf.beforeToolExecute(toolInput("read_file", new AbortController().signal, { path: "docs/../docs/./guide.md" })), { allow: true });
    assert.equal(out.text(), "");
    await expectPromptAndAnswer(conf, out, "shell_exec", { command: "cat docs/guide.md" });
    await expectPromptAndAnswer(conf, out, "read_file", { path: "docs/../secrets.txt" });
    conf.endRun();
    await expectPromptAndAnswer(conf, out, "read_file", { path: "docs/guide.md" });

    const pOut = outputBuffer();
    const pRule: RunAuthorization = { directory, tools: ["read_file", "search_files", "list_directory", "write_file", "edit_file"], allowedPaths: ["docs"], lifetime: "run" };
    const pConf = moduleConfirmation(pOut, { directory, persistentAuthorizations: [pRule] });
    for (const run of [1, 2]) {
      pConf.beginRun();
      for (const t of pRule.tools) assert.deepEqual(await pConf.beforeToolExecute(toolInput(t, new AbortController().signal, { path: "docs/guide.md" })), { allow: true }, `${run}:${t}`);
      pConf.endRun();
    }
    assert.equal(pOut.text(), "");
    await expectPromptAndAnswer(pConf, pOut, "read_file", { path: "docs/../secrets.txt" });
    await expectPromptAndAnswer(pConf, pOut, "search_files", {});
    await expectPromptAndAnswer(pConf, pOut, "shell_exec", { command: "ls" });
  });

  it("restricts one-Run shell authorization to Docker sandbox mode without widening to file tools", async () => {
    for (const mode of ["host", "none"] as const) {
      const out = outputBuffer(), conf = moduleConfirmation(out, { shellSandboxMode: mode });
      assert.throws(() => conf.setPendingShellAuthorization(), /requires Docker sandbox mode/);
      await expectPromptAndAnswer(conf, out, "shell_exec", { command: "pwd" });
    }
    const dOut = outputBuffer(), dConf = moduleConfirmation(dOut, { shellSandboxMode: "docker" });
    dConf.setPendingShellAuthorization();
    dConf.beginRun();
    assert.deepEqual(await dConf.beforeToolExecute(toolInput("shell_exec", new AbortController().signal, { command: "pwd" })), { allow: true });
    assert.equal(dOut.text(), "");
    await expectPromptAndAnswer(dConf, dOut, "read_file", { path: "notes.md" });
    dConf.endRun();
    await expectPromptAndAnswer(dConf, dOut, "shell_exec", { command: "pwd" });
  });

  it("enforces exact-origin one-Run web authorization, feed_read confirmation, and web_search denial latch", async () => {
    const out = outputBuffer(), conf = moduleConfirmation(out);
    assert.throws(() => conf.setPendingWebAuthorization(["https://example.com/docs"]), /exact origin/);
    assert.throws(() => conf.setPendingWebAuthorization(["file:///tmp"]), /http or https/);

    conf.setPendingWebAuthorization(["https://example.com/", "http://docs.example.test"]);
    conf.beginRun();
    for (const url of ["https://example.com/docs/start", "http://docs.example.test:80/guide"]) {
      assert.deepEqual(await conf.beforeToolExecute(toolInput("web_fetch", new AbortController().signal, { url })), { allow: true });
    }
    assert.equal(out.text(), "");
    await expectPromptAndAnswer(conf, out, "web_fetch", { url: "https://example.com.evil.test/docs" }, "n");
    await expectPromptAndAnswer(conf, out, "feed_read", { url: "https://example.com/feed.xml" }, "n");
    conf.endRun();
    await expectPromptAndAnswer(conf, out, "web_fetch", { url: "https://example.com/a" }, "n");

    conf.setPendingWebAuthorization(["https://nodejs.org"]);
    conf.beginRun();
    await expectPromptAndAnswer(conf, out, "web_search", { query: "event loop" }, "n");
    const lenAfterDeny = out.text().length;
    for (const [toolName, url] of [["web_fetch", "https://nodejs.org/docs"], ["feed_read", "https://nodejs.org/feed.xml"]] as const) {
      assert.deepEqual(await conf.beforeToolExecute(toolInput(toolName, new AbortController().signal, { url })), { allow: false, reason: "web_search was denied in this Run" });
    }
    assert.equal(out.text().length, lenAfterDeny);
    conf.endRun();

    conf.beginRun();
    const searchAc = new AbortController();
    const abortedSearch = conf.beforeToolExecute(toolInput("web_search", searchAc.signal, { query: "q" }));
    await Promise.resolve();
    searchAc.abort(new Error("cancelled"));
    await assert.rejects(Promise.resolve(abortedSearch), /cancelled/);
    await expectPromptAndAnswer(conf, out, "web_search", { query: "q" }, "y");
    await expectPromptAndAnswer(conf, out, "web_fetch", { url: "https://nodejs.org/docs" }, "n");
    conf.endRun();
  });
});
