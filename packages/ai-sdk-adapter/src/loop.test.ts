import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { APICallError, convertToModelMessages, simulateReadableStream, tool, type UIMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import {
  AgentError, DefaultAgentRuntime, InMemoryAgentCatalog, InMemoryAgentStore, JsonlAgentStore,
  type AgentDefinition, type AgentEvent, type AgentLoopInput, type AgentStore, type BeforeRunFinish, type BeforeToolExecute,
} from "@serika/core";
import { AiSdkAgentLoop, type AiSdkAgentLoopOptions } from "./loop.js";
import { InMemoryModelRegistry, ToolRegistry, type RegisteredTool } from "./registries.js";

const usage = {
  inputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 2, text: 2, reasoning: undefined },
};

const definition: AgentDefinition = {
  id: "test", version: "1", instructions: "Use tools", model: "test", tools: ["double", "increment"],
  limits: { maxSteps: 4, totalTimeoutMs: 5_000, stepTimeoutMs: 2_000 },
};

const userMessage = (text = "calculate"): UIMessage => ({ id: "user-1", role: "user", parts: [{ type: "text", text }] });

function streamChunks(chunks: readonly Record<string, unknown>[], finishReason = "stop") {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start" as const, warnings: [] },
        ...(chunks as never[]),
        { type: "finish" as const, finishReason: { unified: finishReason as never, raw: undefined }, usage },
      ],
    }),
  };
}

const textParts = (text: string) =>
  text.length > 0 ? [{ type: "text-start", id: "t1" }, { type: "text-delta", id: "t1", delta: text }, { type: "text-end", id: "t1" }] : [];
const textResponse = (text: string) => streamChunks(textParts(text), "stop");
const finishResponse = (finishReason: string, text = "") => streamChunks(textParts(text), finishReason);
const toolCallResponse = (finishReason = "tool-calls", id = "finish-check-call", name = "double", input: unknown = { value: 2 }) =>
  streamChunks([{ type: "tool-call", toolCallId: id, toolName: name, input: typeof input === "string" ? input : JSON.stringify(input) }], finishReason);
const multipleToolCallResponse = (finishReason = "tool-calls") =>
  streamChunks([
    { type: "tool-call", toolCallId: "first-call", toolName: "double", input: '{"value":2}' },
    { type: "tool-call", toolCallId: "second-call", toolName: "double", input: '{"value":3}' },
  ], finishReason);

const apiError = (statusCode: number, isRetryable = statusCode >= 500, responseBody?: string, message = `HTTP ${statusCode}`) =>
  new APICallError({
    message, url: "https://model.test/v1/chat/completions", requestBodyValues: {}, statusCode, isRetryable,
    ...(responseBody ? { responseBody } : {}),
  });

function doubleTool(
  execute: (input: { value: number }, ctx: { toolCallId: string }) => Promise<unknown> | unknown = ({ value }) => ({ value: value * 2 }),
  meta: Partial<RegisteredTool["metadata"]> = {},
) {
  return new ToolRegistry([{
    metadata: { name: "double", version: "1", risk: "read", timeoutMs: 1_000, idempotent: true, ...meta },
    tool: tool({ inputSchema: z.object({ value: z.number() }), execute: (i, c) => execute(i, c) }),
  }]);
}

function createEmit(events: AgentEvent[]) {
  let id = 0;
  return async (type: AgentEvent["type"], data: unknown) => {
    events.push({ id: `event-${++id}`, type, data, runId: "run", threadId: "thread", sequence: id, occurredAt: new Date(0).toISOString() } as AgentEvent);
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>((r) => { resolve = r; }), resolve };
}

function waitForAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

async function within400ms<T>(pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("still pending after 400ms")), 400); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

class CountingStore extends InMemoryAgentStore {
  saveCount = 0;
  override async save(threadId: string, messages: UIMessage[]): Promise<void> {
    this.saveCount += 1;
    await super.save(threadId, messages);
  }
}

type DoStreamFn = NonNullable<NonNullable<ConstructorParameters<typeof MockLanguageModelV3>[0]>["doStream"]>;

function makeLoopRuntime(opts: {
  doStream: DoStreamFn;
  tools?: ToolRegistry;
  def?: Partial<AgentDefinition>;
  store?: AgentStore;
  loopOpts?: Omit<AiSdkAgentLoopOptions, "models" | "tools">;
  beforeToolExecute?: BeforeToolExecute;
  beforeRunFinish?: BeforeRunFinish;
}) {
  const model = new MockLanguageModelV3({ doStream: opts.doStream });
  return new DefaultAgentRuntime({
    catalog: new InMemoryAgentCatalog([{ ...definition, tools: ["double"], ...opts.def }]),
    store: opts.store ?? new CountingStore(),
    loop: new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ test: model }), tools: opts.tools ?? doubleTool(), ...opts.loopOpts }),
    ...(opts.beforeToolExecute ? { beforeToolExecute: opts.beforeToolExecute } : {}),
    ...(opts.beforeRunFinish ? { beforeRunFinish: opts.beforeRunFinish } : {}),
  });
}

function runLoop<TContext = unknown>(
  doStream: DoStreamFn,
  opts: Partial<AgentLoopInput<TContext>> & {
    tools?: ToolRegistry;
    loopOpts?: Omit<AiSdkAgentLoopOptions, "models" | "tools">;
    def?: Partial<AgentDefinition<TContext>>;
    events?: AgentEvent[];
  } = {},
) {
  let id = 0;
  const events = opts.events ?? [];
  const loop = new AiSdkAgentLoop({
    models: new InMemoryModelRegistry({ test: new MockLanguageModelV3({ doStream }) }),
    tools: opts.tools ?? new ToolRegistry(),
    ...opts.loopOpts,
  });
  return loop.execute({
    definition: { ...definition, tools: [], ...opts.def } as AgentDefinition<TContext>,
    messages: opts.messages ?? [userMessage()],
    signal: opts.signal ?? new AbortController().signal,
    generateId: opts.generateId ?? (() => `msg-${++id}`),
    emit: opts.emit ?? createEmit(events),
    ...(opts.context !== undefined ? { context: opts.context } : {}),
    ...(opts.steering ? { steering: opts.steering } : {}),
    ...(opts.prepareModelContext ? { prepareModelContext: opts.prepareModelContext } : {}),
    ...(opts.beforeToolExecute ? { beforeToolExecute: opts.beforeToolExecute } : {}),
    ...(opts.afterToolCall ? { afterToolCall: opts.afterToolCall } : {}),
    ...(opts.beforeRunFinish ? { beforeRunFinish: opts.beforeRunFinish } : {}),
  });
}

describe("afterToolCall & beforeRunFinish hooks", () => {
  it("scopes afterToolCall runMessages and request-only feedback, and enforces stop/invalid decisions without replay", async () => {
    const seen: UIMessage[][] = [];
    const prompts: unknown[] = [];
    const events: AgentEvent[] = [];
    let calls = 0;
    const res = await runLoop(
      async (req) => { prompts.push(req.prompt); return calls++ >= 2 ? textResponse("done") : toolCallResponse(); },
      {
        tools: doubleTool(() => ({ value: 4 })), def: { tools: ["double"] }, events,
        afterToolCall: (input) => { seen.push(input.runMessages); return seen.length === 1 ? { kind: "feedback", text: "HOST_NOTE once" } : undefined; },
      },
    );
    assert.equal(res.text, "done");
    assert.equal(seen.length, 2);
    assert.ok(seen.every((msgs) => msgs.every((m) => m.id !== "user-1")));
    assert.deepEqual(seen[0]!.at(-1)!.parts.at(-1), {
      type: "dynamic-tool", toolName: "double", toolCallId: "finish-check-call",
      state: "output-available", input: { value: 2 }, output: { value: 4 },
    });
    assert.match(JSON.stringify(prompts[1]), /HOST_NOTE once/);
    assert.doesNotMatch(JSON.stringify([prompts[0], prompts[2], res.messages, events]), /HOST_NOTE/);

    const stopEvents: AgentEvent[] = [];
    let stopCalls = 0, stopExecs = 0;
    await assert.rejects(
      runLoop(async () => { stopCalls++; return toolCallResponse(); }, {
        tools: doubleTool(() => { stopExecs++; return { value: 4 }; }), def: { tools: ["double"] }, events: stopEvents,
        afterToolCall: () => ({ kind: "stop", message: "host stop" }),
      }),
      (e: unknown) => e instanceof AgentError && e.data.code === "RUN_LIMIT_EXCEEDED" && e.data.message === "host stop",
    );
    assert.deepEqual({ stopCalls, stopExecs }, { stopCalls: 1, stopExecs: 1 });
    assert.equal(stopEvents.filter((e) => e.type === "tool.call.completed").length, 1);
    assert.equal(stopEvents.filter((e) => e.type === "tool.call.failed").length, 0);

    for (const badHook of [() => { throw new Error("boom"); }, () => ({ kind: "feedback", text: " " }) as never, () => "stop" as never]) {
      let execs = 0;
      await assert.rejects(
        runLoop(async () => toolCallResponse(), {
          tools: doubleTool(() => { execs++; return { value: 4 }; }), def: { tools: ["double"] }, afterToolCall: badHook,
        }),
        (e: unknown) => e instanceof AgentError && e.data.code === "INTERNAL",
      );
      assert.equal(execs, 1);
    }
  });

  it("handles beforeRunFinish continuation within step budget and aborts unfinished completion checks", async () => {
    let calls = 0, approvals = 0, execs = 0;
    const outcome = await runLoop(async () => (++calls === 2 ? toolCallResponse() : textResponse("done")), {
      tools: doubleTool(() => { execs++; return { value: 4 }; }), def: { tools: ["double"] },
      beforeToolExecute: () => { approvals++; return { allow: true }; },
      beforeRunFinish: (i) => (i.corrections === 0 ? { kind: "continue", feedback: "Need double receipt" } : { kind: "stop", reason: "delivered" }),
    });
    assert.deepEqual({ calls, approvals, execs }, { calls: 3, approvals: 1, execs: 1 });
    assert.deepEqual(outcome.completion, { reason: "delivered", corrections: 1 });

    const bounded = await runLoop(async () => textResponse("done"), {
      def: { limits: { ...definition.limits, maxSteps: 1 } },
      beforeRunFinish: () => ({ kind: "continue", feedback: "missing" }),
    });
    assert.deepEqual(bounded.completion, { reason: "budget_exhausted", corrections: 0 });

    const abort = new AbortController();
    let abortCalls = 0;
    await assert.rejects(
      runLoop(async () => { abortCalls++; return textResponse("done"); }, {
        signal: abort.signal,
        beforeRunFinish: async () => { abort.abort(new Error("cancel completion")); return new Promise<never>(() => {}); },
      }),
      /cancel completion/,
    );
    assert.equal(abortCalls, 1);
  });
});

describe("Uncooperative provider deadlines & cancellation", () => {
  for (const mode of ["request-hangs", "stream-hangs"] as const) {
    for (const stop of ["step-timeout", "total-timeout", "cancel"] as const) {
      it(`settles ${mode} on ${stop} without provider cooperation or late reopen`, async () => {
        const started = deferred();
        const release = deferred<ReturnType<typeof toolCallResponse>>();
        let close = () => {}, calls = 0, execs = 0, approvals = 0;
        const events: AgentEvent[] = [];
        const store = new CountingStore();
        const runtime = makeLoopRuntime({
          store,
          def: { limits: { maxSteps: 4, stepTimeoutMs: stop === "step-timeout" ? 40 : 2_000, totalTimeoutMs: stop === "total-timeout" ? 100 : 5_000 } },
          tools: doubleTool(() => { execs++; return { value: 4 }; }),
          beforeToolExecute: () => { approvals++; return { allow: true }; },
          doStream: async () => {
            calls++;
            started.resolve();
            if (mode === "request-hangs") return release.promise;
            return { stream: new ReadableStream({ start(c) { c.enqueue({ type: "stream-start", warnings: [] }); close = () => c.close(); } }) };
          },
        });
        const handle = await runtime.run({ agentId: "test", threadId: "cancel-wait", messages: [userMessage()] });
        const observed = (async () => { for await (const e of handle.events) events.push(e); })();
        try {
          await within400ms(started.promise);
          if (stop === "cancel") await handle.cancel("stop");
          const result = await within400ms(handle.result);
          await observed;
          assert.equal(result.status, stop === "step-timeout" ? "failed" : stop === "total-timeout" ? "timed_out" : "cancelled");
          assert.equal(result.error?.code, stop === "step-timeout" ? "MODEL_TIMEOUT" : stop === "total-timeout" ? "RUN_TIMEOUT" : "RUN_CANCELLED");
          const countAtEnd = events.length;
          release.resolve(toolCallResponse());
          await new Promise((r) => setImmediate(r));
          assert.equal(events.length, countAtEnd);
          assert.deepEqual({ calls, approvals, execs, saves: store.saveCount }, { calls: 1, approvals: 0, execs: 0, saves: 0 });
        } finally {
          await handle.cancel("cleanup");
          release.resolve(toolCallResponse());
          close();
          await handle.result;
          await observed;
        }
      });
    }
  }

  it("never replays a completed step-1 tool when step 2 is cancelled mid-flight", async () => {
    const started = deferred();
    const release = deferred<ReturnType<typeof toolCallResponse>>();
    let calls = 0, execs = 0;
    const runtime = makeLoopRuntime({
      doStream: async () => (++calls === 1 ? toolCallResponse() : (started.resolve(), release.promise)),
      tools: doubleTool(() => { execs++; return { value: 4 }; }),
    });
    const handle = await runtime.run({ agentId: "test", threadId: "no-replay", messages: [userMessage()] });
    await within400ms(started.promise);
    await handle.cancel("cancel step 2");
    assert.equal((await within400ms(handle.result)).status, "cancelled");
    release.resolve(toolCallResponse());
    await new Promise((r) => setImmediate(r));
    assert.deepEqual({ calls, execs }, { calls: 2, execs: 1 });
  });
});

describe("AiSdkAgentLoop model retries, timeouts, and context preparation", () => {
  it("retries transient empty-step errors, respects opt-in/agent exclusions/attempt limits, and classifies non-retryable errors", async () => {
    const setupAc = new AbortController();
    let setupCalls = 0;
    await assert.rejects(
      runLoop(async () => { setupCalls++; return textResponse("x"); }, {
        signal: setupAc.signal, emit: async (t) => { if (t === "step.started") setupAc.abort("before model"); },
      }),
    );
    assert.equal(setupCalls, 0);

    for (const [label, makeErr, expectedCode] of [
      ["503", () => apiError(503), "MODEL_UNAVAILABLE"],
      ["429", () => apiError(429, true), "MODEL_RATE_LIMIT"],
      ["408", () => apiError(408, true), "MODEL_UNAVAILABLE"],
      ["502", () => apiError(502, true), "MODEL_UNAVAILABLE"],
      ["nested-api", () => new Error("wrap", { cause: apiError(503) }), "MODEL_UNAVAILABLE"],
      ["nested-dns", () => new Error("wrap", { cause: Object.assign(new Error("dns"), { code: "ENOTFOUND" }) }), "MODEL_UNAVAILABLE"],
    ] as const) {
      let calls = 0;
      const events: AgentEvent[] = [];
      const res = await runLoop(async () => (++calls === 1 ? Promise.reject(makeErr()) : textResponse("recovered")), {
        loopOpts: { modelRetryDelaysMs: [0] }, events,
      });
      assert.equal(res.text, "recovered", label);
      assert.equal(calls, 2, label);
      assert.equal(events.find((e) => e.type === "model.retry.scheduled")?.data.error.code, expectedCode, label);
    }

    for (const [delays, disabled, status, expectedCalls, expectedCode] of [
      [undefined, [], 503, 1, "MODEL_UNAVAILABLE"],
      [[0, 0], ["test"], 503, 1, "MODEL_UNAVAILABLE"],
      [[0, 0], [], 503, 3, "MODEL_UNAVAILABLE"],
      [[0, 0], [], 401, 1, "MODEL_AUTH"],
      [[0, 0], [], 403, 1, "MODEL_AUTH"],
      [[0, 0], [], 501, 1, "MODEL_BAD_RESPONSE"],
      [[0, 0], [], 400, 1, "MODEL_BAD_RESPONSE"],
    ] as const) {
      let calls = 0;
      const events: AgentEvent[] = [];
      await assert.rejects(
        runLoop(async () => { calls++; throw apiError(status, true); }, {
          loopOpts: { ...(delays ? { modelRetryDelaysMs: delays } : {}), modelRetryDisabledAgentIds: disabled }, events,
        }),
        (e: unknown) => e instanceof AgentError && e.data.code === expectedCode,
      );
      assert.equal(calls, expectedCalls);
      assert.equal(events.filter((e) => e.type === "model.retry.scheduled").length, expectedCalls - 1);
    }

    for (const firstChunk of [
      [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "partial" }],
      [{ type: "tool-call", toolCallId: "c1", toolName: "double", input: '{"value":2}' }],
      [{ type: "tool-input-start", id: "c1", toolName: "double" }],
    ]) {
      let calls = 0;
      const events: AgentEvent[] = [];
      await assert.rejects(
        runLoop(async () => {
          calls++;
          return { stream: simulateReadableStream({ chunks: [{ type: "stream-start", warnings: [] }, ...(firstChunk as never[]), { type: "error", error: apiError(503) }] }) };
        }, { tools: doubleTool(), def: { tools: ["double"] }, loopOpts: { modelRetryDelaysMs: [0, 0] }, events }),
        (e: unknown) => e instanceof AgentError && e.data.code === "MODEL_UNAVAILABLE",
      );
      assert.equal(calls, 1);
      assert.equal(events.some((e) => e.type === "model.retry.scheduled"), false);
    }

    const retryAc = new AbortController();
    let retryCalls = 0;
    await assert.rejects(
      runLoop(async () => { retryCalls++; throw apiError(503); }, {
        signal: retryAc.signal, loopOpts: { modelRetryDelaysMs: [10_000] },
        emit: async (t) => { if (t === "model.retry.scheduled") retryAc.abort("stop retry"); },
      }),
      (e: unknown) => e instanceof DOMException && e.name === "AbortError",
    );
    assert.equal(retryCalls, 1);

    let stepRetryCalls = 0, toolExecs = 0;
    const stepRetryRes = await runLoop(
      async () => {
        stepRetryCalls++;
        return stepRetryCalls === 1 ? toolCallResponse() : stepRetryCalls === 2 ? Promise.reject(apiError(503)) : textResponse("done after tool");
      },
      { tools: doubleTool(() => { toolExecs++; return { value: 4 }; }), def: { tools: ["double"] }, loopOpts: { modelRetryDelaysMs: [0] } },
    );
    assert.equal(stepRetryRes.text, "done after tool");
    assert.deepEqual({ stepRetryCalls, toolExecs }, { stepRetryCalls: 3, toolExecs: 1 });
  });

  it("refreshes foreground modelIdleTimeoutMs only on non-empty progress and retries empty step timeouts", async () => {
    const reader = textResponse("done").stream.getReader();
    const res = await runLoop(
      async () => ({
        stream: new ReadableStream({
          async pull(c) { await new Promise((r) => setTimeout(r, 20)); const next = await reader.read(); if (next.done) c.close(); else c.enqueue(next.value); },
          cancel: () => reader.cancel(),
        }),
      }),
      { def: { limits: { ...definition.limits, stepTimeoutMs: 40, modelIdleTimeoutMs: 100 } } },
    );
    assert.equal(res.text, "done");

    let interval: ReturnType<typeof setInterval>;
    try {
      await assert.rejects(
        runLoop(
          async () => ({
            stream: new ReadableStream({
              start(c) { c.enqueue({ type: "stream-start", warnings: [] }); c.enqueue({ type: "text-start", id: "t1" }); interval = setInterval(() => c.enqueue({ type: "text-delta", id: "t1", delta: "" }), 5); },
              cancel: () => clearInterval(interval),
            }),
          }),
          { def: { limits: { ...definition.limits, stepTimeoutMs: 2_000, modelIdleTimeoutMs: 40 } }, signal: AbortSignal.timeout(400) },
        ),
        (e: unknown) => e instanceof AgentError && e.data.code === "MODEL_TIMEOUT",
      );
    } finally {
      clearInterval(interval!);
    }

    let timeoutCalls = 0;
    const timeoutEvents: AgentEvent[] = [];
    const recovered = await runLoop(
      async ({ abortSignal }) => (++timeoutCalls === 1 ? waitForAbort(abortSignal!) : textResponse("recovered")),
      { def: { limits: { ...definition.limits, stepTimeoutMs: 30 } }, loopOpts: { modelRetryDelaysMs: [0] }, events: timeoutEvents },
    );
    assert.equal(recovered.text, "recovered");
    assert.equal(timeoutEvents.find((e) => e.type === "model.retry.scheduled")?.data.error.code, "MODEL_TIMEOUT");
  });

  it("clones messages in prepareModelContext, validates output, and recalibrates provider overflow once without replay", async () => {
    const orig = userMessage("original");
    let promptSeen: unknown;
    const prepOutcome = await runLoop(
      async ({ prompt }) => { promptSeen = prompt; return textResponse("ok"); },
      {
        messages: [orig], context: { userId: "u1" },
        prepareModelContext: ({ messages, context }) => {
          assert.deepEqual(context, { userId: "u1" });
          messages[0]!.parts = [{ type: "text", text: "prepared" }];
          return messages;
        },
      },
    );
    assert.match(JSON.stringify(promptSeen), /prepared/);
    assert.deepEqual(prepOutcome.messages[0], orig);

    await assert.rejects(
      runLoop(async () => textResponse("x"), { prepareModelContext: () => "invalid" as never }),
      (e: unknown) => e instanceof AgentError && e.data.code === "CONTEXT_PREPARE_FAILED",
    );
    const customErr = new AgentError({ code: "CONTEXT_PREPARE_FAILED", message: "known", retryable: false, phase: "runtime" });
    await assert.rejects(runLoop(async () => textResponse("x"), { prepareModelContext: () => { throw customErr; } }), (e: unknown) => e === customErr);

    const prepAc = new AbortController();
    const prepStarted = deferred();
    const prepExec = runLoop(async () => textResponse("x"), {
      signal: prepAc.signal, prepareModelContext: () => { prepStarted.resolve(); return new Promise(() => {}); },
    });
    await prepStarted.promise;
    prepAc.abort("abort prep");
    await assert.rejects(prepExec);

    const overflowErr = apiError(400, false, JSON.stringify({ error: { code: "context_length_exceeded", input_tokens: 42000 } }), "context length exceeded: input 42000 tokens");
    let ovCalls = 0, ovTools = 0, ovRecovered = 0;
    const ovRes = await runLoop(
      async (req) => {
        ovCalls++;
        if (ovCalls === 1) return toolCallResponse();
        if (ovCalls === 2) throw overflowErr;
        assert.match(JSON.stringify(req.prompt), /bounded/);
        return textResponse("done");
      },
      {
        tools: doubleTool(() => { ovTools++; return { value: 4 }; }), def: { tools: ["double"] },
        prepareModelContext: ({ messages, contextOverflow }) => {
          if (!contextOverflow) return messages;
          ovRecovered++;
          assert.equal(contextOverflow.inputTokens, 42000);
          return [...messages, { id: "bounded", role: "assistant", parts: [{ type: "text", text: "bounded" }] }];
        },
      },
    );
    assert.deepEqual({ text: ovRes.text, ovCalls, ovTools, ovRecovered }, { text: "done", ovCalls: 3, ovTools: 1, ovRecovered: 1 });

    for (const started of [false, true]) {
      let calls = 0, recovered = 0;
      await assert.rejects(
        runLoop(async () => {
          calls++;
          if (!started) throw overflowErr;
          return { stream: simulateReadableStream({ chunks: [{ type: "stream-start", warnings: [] }, { type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: "started" }, { type: "error", error: overflowErr }] }) };
        }, { prepareModelContext: ({ messages, contextOverflow }) => { if (contextOverflow) recovered++; return messages; } }),
        /Model stream returned an error/,
      );
      assert.deepEqual({ calls, recovered }, { calls: started ? 1 : 2, recovered: started ? 0 : 1 });
    }
  });

  it("validates finishReason consistency and blocks truncated tool calls before execution", async () => {
    assert.equal((await runLoop(async () => finishResponse("stop"))).text, "");
    for (const [reason, resp] of [
      ["tool-calls", () => finishResponse("tool-calls")],
      ["stop", () => toolCallResponse("stop")],
      ["content-filter", () => finishResponse("content-filter")],
      ["error", () => finishResponse("error")],
      ["other", () => finishResponse("other")],
      ["unrecognized", () => finishResponse("unrecognized")],
      ["length", () => toolCallResponse("length")],
    ] as const) {
      let execs = 0, prechecks = 0;
      const events: AgentEvent[] = [];
      await assert.rejects(
        runLoop(async () => resp(), {
          tools: doubleTool(() => { execs++; return { value: 4 }; }), def: { tools: ["double"] },
          beforeToolExecute: () => { prechecks++; return { allow: true }; }, events,
        }),
        (e: unknown) => e instanceof AgentError && e.data.code === "MODEL_BAD_RESPONSE" && e.message.includes(reason),
      );
      assert.deepEqual({ execs, prechecks }, { execs: 0, prechecks: 0 });
      assert.equal(events.some((e) => e.type === "tool.call.started"), false);
    }
  });
});

describe("Tool loop, validation diagnostics, permissions, timeouts, and side-effect invariants", () => {
  it("executes multi-tool steps sequentially when unbatched, strips execute from definitions, and enforces maxSteps", async () => {
    const order: string[] = [];
    const tools = new ToolRegistry([
      {
        metadata: { name: "double", version: "1", risk: "read", timeoutMs: 1_000, idempotent: true },
        tool: tool({ title: "Double a number", inputSchema: z.object({ value: z.number() }), execute: async ({ value }) => { order.push("double:start"); await Promise.resolve(); order.push("double:end"); return { value: value * 2 }; } }),
      },
      {
        metadata: { name: "increment", version: "1", risk: "read", timeoutMs: 1_000, idempotent: true },
        tool: tool({ inputSchema: z.object({ value: z.number() }), execute: async ({ value }) => { order.push("inc:start"); await Promise.resolve(); order.push("inc:end"); return { value: value + 1 }; } }),
      },
    ]);
    const defTool = tools.definitions(["double"]).double!;
    assert.equal("execute" in defTool, false);
    assert.equal(defTool.title, "Double a number");

    let step = 0;
    const outcome = await runLoop(
      async () => (++step === 1
        ? streamChunks([{ type: "tool-call", toolCallId: "c1", toolName: "double", input: '{"value":20}' }, { type: "tool-call", toolCallId: "c2", toolName: "increment", input: '{"value":41}' }], "tool-calls")
        : textResponse("42")),
      { tools, def: { tools: ["double", "increment"] } },
    );
    assert.equal(outcome.text, "42");
    assert.deepEqual(order, ["double:start", "double:end", "inc:start", "inc:end"]);
    assert.deepEqual(outcome.usage, { inputTokens: 6, outputTokens: 4, totalTokens: 10 });

    await assert.rejects(
      runLoop(async () => toolCallResponse(), { tools, def: { tools: ["double"], limits: { ...definition.limits, maxSteps: 1 } } }),
      (e: unknown) => e instanceof AgentError && e.data.code === "RUN_LIMIT_EXCEEDED",
    );
  });

  it("reports privacy-safe invalid-input hints without executing or revalidating, and requires approval on corrected call", async () => {
    let step = 0, execs = 0, approvals = 0;
    const res = await runLoop(
      async (params) => {
        step++;
        if (step === 2) assert.match(JSON.stringify(params.prompt), /value: required/);
        return step === 3 ? textResponse("4") : toolCallResponse("tool-calls", step === 1 ? "bad" : "good", "double", step === 1 ? { Value: 2 } : { value: 2 });
      },
      {
        tools: doubleTool(({ value }) => { execs++; return { value: value * 2 }; }, { risk: "write", idempotent: false }),
        def: { tools: ["double"] },
        beforeToolExecute: (call) => { approvals++; assert.equal(call.toolCallId, "good"); return { allow: true }; },
      },
    );
    assert.deepEqual({ text: res.text, step, execs, approvals }, { text: "4", step: 3, execs: 1, approvals: 1 });

    for (const [rawInput, expected, expectedValidations] of [
      ['{"text":"PRIVATE_TEXT","kind":"PRIVATE_VALUE"}', /kind: invalid value/, 0],
      ['{"text":"PRIVATE_TEXT","sourceQuote":42}', /sourceQuote: invalid type/, 0],
      ['{"kind":"preference"}', /text: required/, 0],
      ['{"text":"PRIVATE_TEXT","sourceQuote":"PRIVATE_QUOTE"}', /Field combination or object constraints failed/, 1],
      ['{"text":"PRIVATE_TEXT",', /Invalid JSON arguments/, 0],
      ['{"text":"PRIVATE_TEXT","PRIVATE_FIELD":"PRIVATE_VALUE"}', /Field combination or object constraints failed/, 0],
    ] as const) {
      let calls = 0, validations = 0;
      const events: AgentEvent[] = [];
      const schema = z.object({
        text: z.string(), kind: z.enum(["preference", "fact"]).optional(),
        sourceQuote: z.string().optional(), sourceMessageId: z.string().optional(),
      }).strict().superRefine(async (v, ctx) => {
        validations++;
        if ((v.sourceQuote === undefined) !== (v.sourceMessageId === undefined)) ctx.addIssue({ code: "custom", message: `PRIVATE_MSG ${v.text}` });
      });
      await runLoop(
        async () => (++calls > 1 ? textResponse("fix") : toolCallResponse("tool-calls", "inv", "remember", rawInput)),
        {
          tools: new ToolRegistry([{ metadata: { name: "remember", version: "1", risk: "write", timeoutMs: 1_000, idempotent: false }, tool: tool({ inputSchema: schema, execute: () => ({ ok: true }) }) }]),
          def: { tools: ["remember"] }, events,
        },
      );
      const failure = events.find((e) => e.type === "tool.call.failed");
      assert.ok(failure?.type === "tool.call.failed");
      assert.equal(failure.data.error.code, "TOOL_INVALID_INPUT");
      assert.match(failure.data.error.message, expected);
      assert.doesNotMatch(JSON.stringify(failure), /PRIVATE_/);
      assert.equal(validations, expectedValidations);
    }
  });

  it("handles idempotent tool errors, unavailableToolFeedback soft rejections, precheck cloning/denial/validation, and tool timeouts", async () => {
    let errCalls = 0;
    const errRes = await runLoop(async () => (++errCalls === 1 ? toolCallResponse() : textResponse("handled")), {
      tools: doubleTool(() => { throw new Error("private tool failure"); }), def: { tools: ["double"] },
    });
    assert.match(JSON.stringify(errRes.messages), /TOOL_EXECUTION_FAILED/);
    assert.doesNotMatch(JSON.stringify(errRes.messages), /private tool failure/);

    await assert.rejects(
      runLoop(async () => toolCallResponse(), {
        tools: doubleTool(() => { throw new AgentError({ code: "CONTEXT_PREPARE_FAILED", message: "oversized", retryable: false, phase: "runtime" }); }),
        def: { tools: ["double"] },
      }),
      (e: unknown) => e instanceof AgentError && e.data.code === "CONTEXT_PREPARE_FAILED",
    );

    const fb = "Tool unavailable in current Run state.";
    for (const mode of ["continue", "budget", "missing", "__proto__"] as const) {
      let calls = 0;
      const events: AgentEvent[] = [];
      const p = runLoop(
        async () => (++calls === 2 && mode === "continue" ? textResponse("ok") : toolCallResponse("tool-calls", `u-${calls}`, mode === "missing" || mode === "__proto__" ? mode : "removed", {})),
        { def: { tools: [], limits: { ...definition.limits, maxSteps: 2 }, unavailableToolFeedback: { removed: fb } }, events },
      );
      if (mode === "continue") {
        assert.equal((await p).text, "ok");
        assert.equal(events.find((e) => e.type === "tool.call.failed")?.data.error.code, "TOOL_SOFT_REJECTED");
      } else {
        await assert.rejects(p, (e: unknown) => e instanceof AgentError && e.data.code === (mode === "budget" ? "RUN_LIMIT_EXCEEDED" : "TOOL_NOT_FOUND"));
      }
    }

    let execInput: unknown, step = 0;
    const executedTools: string[] = [];
    const multiTools = new ToolRegistry([
      { metadata: { name: "double", version: "1", risk: "write", timeoutMs: 1_000, idempotent: true }, tool: tool({ inputSchema: z.object({ value: z.number() }), execute: (i) => { executedTools.push("double"); return { value: i.value * 2 }; } }) },
      { metadata: { name: "increment", version: "1", risk: "write", timeoutMs: 1_000, idempotent: true }, tool: tool({ inputSchema: z.object({ value: z.number() }), execute: (i) => { execInput = i; executedTools.push("increment"); return { value: i.value + 1 }; } }) },
    ]);
    const denyRes = await runLoop(
      async () => (++step === 1
        ? streamChunks([{ type: "tool-call", toolCallId: "d1", toolName: "double", input: '{"value":20}' }, { type: "tool-call", toolCallId: "i1", toolName: "increment", input: '{"value":2}' }], "tool-calls")
        : textResponse("continued")),
      {
        tools: multiTools, def: { tools: ["double", "increment"] }, context: { userId: "u1" },
        beforeToolExecute: (call) => { assert.deepEqual(call.context, { userId: "u1" }); (call.input as { value: number }).value = 99; return call.toolName === "double" ? { allow: false, reason: "denied" } : { allow: true }; },
      },
    );
    assert.equal(denyRes.text, "continued");
    assert.deepEqual(executedTools, ["increment"]);
    assert.deepEqual(execInput, { value: 2 });
    assert.match(JSON.stringify(denyRes.messages), /TOOL_DENIED/);

    const preservedPrecheck = new AgentError({ code: "TOOL_PRECHECK_FAILED", message: "down", retryable: false, phase: "tool" });
    await assert.rejects(
      runLoop(async () => toolCallResponse(), { tools: doubleTool(), def: { tools: ["double"] }, beforeToolExecute: () => { throw preservedPrecheck; } }),
      (e: unknown) => e === preservedPrecheck,
    );
    for (const badPrecheck of [() => { throw new Error("boom"); }, () => ({ allow: false }), () => null, () => ({ allow: "yes" }), () => ({ allow: false, reason: "  " })]) {
      await assert.rejects(
        runLoop(async () => toolCallResponse(), { tools: doubleTool(), def: { tools: ["double"] }, beforeToolExecute: badPrecheck as unknown as BeforeToolExecute }),
        (e: unknown) => e instanceof AgentError && e.data.code === "TOOL_PRECHECK_FAILED",
      );
    }

    let waitStep = 0;
    const waitRes = await runLoop(async () => (++waitStep === 1 ? toolCallResponse() : textResponse("ok")), {
      tools: doubleTool(async ({ value }) => { await new Promise((r) => setTimeout(r, 35)); return { value: value * 2 }; }, { timeoutMs: 200 }),
      def: { tools: ["double"], limits: { ...definition.limits, stepTimeoutMs: 20 } },
      beforeToolExecute: async () => { await new Promise((r) => setTimeout(r, 30)); return { allow: true }; },
    });
    assert.equal(waitRes.text, "ok");

    let toStep = 0;
    const toRes = await runLoop(async () => (++toStep === 1 ? toolCallResponse() : textResponse("timed out")), {
      tools: doubleTool(() => new Promise(() => {}), { timeoutMs: 10 }), def: { tools: ["double"] },
    });
    assert.match(JSON.stringify(toRes.messages), /timed out after 10ms/);
  });

  it("enforces non-idempotent TOOL_OUTCOME_UNKNOWN across throw, timeout, cancel, and Runtime/JsonlAgentStore persistence without replay", async () => {
    for (const [isTimeout, expectedMatch] of [[false, /TOOL_OUTCOME_UNKNOWN/], [true, /timed out after 10ms/]] as const) {
      const executed: string[] = [];
      const events: AgentEvent[] = [];
      const out = await runLoop(async () => multipleToolCallResponse(), {
        tools: doubleTool((_i, ctx) => { executed.push(ctx.toolCallId); if (isTimeout) return new Promise(() => {}); throw new Error("lost after dispatch"); }, { risk: "external_side_effect", idempotent: false, timeoutMs: 10 }),
        def: { tools: ["double"] }, events,
      });
      assert.equal(out.stopReason, "failed");
      if (out.stopReason === "failed") assert.equal(out.error.code, "TOOL_OUTCOME_UNKNOWN");
      assert.deepEqual(executed, ["first-call"]);
      assert.match(JSON.stringify(events), expectedMatch);
    }

    let knownStep = 0;
    const knownOut = await runLoop(async () => (++knownStep === 1 ? toolCallResponse() : textResponse("known failure")), {
      tools: doubleTool(() => ({ ok: false }), { risk: "external_side_effect", idempotent: false }), def: { tools: ["double"] },
    });
    assert.equal(knownOut.text, "known failure");

    for (const interruption of ["cancel", "total-timeout"] as const) {
      const directory = await mkdtemp(join(tmpdir(), `serika-unknown-${interruption}-`));
      try {
        const threadId = `t-unknown-${interruption}`;
        const committed: UIMessage[] = [{ ...userMessage("earlier"), id: "old-user" }];
        const store = new JsonlAgentStore({ directory });
        await store.save(threadId, committed);

        const entered = deferred();
        const releaseTool = deferred<{ ok: boolean }>();
        const executedIds: string[] = [];
        const prompts: unknown[] = [];
        let modelCalls = 0;
        const doStream: DoStreamFn = async (req) => { prompts.push(req.prompt); return ++modelCalls === 1 ? multipleToolCallResponse() : textResponse("no replay"); };
        const tools = doubleTool((_i, ctx) => { executedIds.push(ctx.toolCallId); entered.resolve(); return releaseTool.promise; }, { risk: "external_side_effect", idempotent: false, timeoutMs: 5_000 });
        const runtime = makeLoopRuntime({
          doStream, tools, store, loopOpts: { modelRetryDelaysMs: [1] },
          def: { limits: { maxSteps: 3, totalTimeoutMs: interruption === "total-timeout" ? 40 : 5_000, stepTimeoutMs: 2_000 } },
        });

        const handle = await runtime.run({ agentId: "test", threadId, messages: [userMessage("mutate")] });
        await within400ms(entered.promise);
        if (interruption === "cancel") await Promise.all([handle.cancel("stop"), handle.cancel("dup")]);
        const result = await within400ms(handle.result);
        await handle.cancel("late");
        releaseTool.resolve({ ok: true });
        await new Promise((r) => setImmediate(r));

        assert.equal(result.status, "failed");
        assert.equal(result.error?.code, "TOOL_OUTCOME_UNKNOWN");
        assert.deepEqual(executedIds, ["first-call"]);

        const reopened = new JsonlAgentStore({ directory });
        const saved = await reopened.getMessages(threadId);
        assert.equal(saved.length, committed.length + 2);
        assert.match(JSON.stringify(saved.at(-1)), /TOOL_OUTCOME_UNKNOWN/);

        const followUp = await makeLoopRuntime({ doStream, tools, store: reopened }).run({
          agentId: "test", threadId, messages: [{ id: "u2", role: "user", parts: [{ type: "text", text: "check" }] }],
        });
        assert.equal((await within400ms(followUp.result)).status, "completed");
        assert.deepEqual(executedIds, ["first-call"]);
        assert.match(JSON.stringify(prompts[1]), /TOOL_OUTCOME_UNKNOWN/);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }

    for (const interruption of ["cancel", "total-timeout"] as const) {
      const store = new CountingStore();
      const entered = deferred();
      const runtime = makeLoopRuntime({
        doStream: async () => toolCallResponse(),
        tools: doubleTool(() => { entered.resolve(); return new Promise(() => {}); }),
        store,
        def: { limits: { maxSteps: 2, totalTimeoutMs: interruption === "total-timeout" ? 40 : 5_000, stepTimeoutMs: 2_000 } },
      });
      const handle = await runtime.run({ agentId: "test", threadId: `t-idem-${interruption}`, messages: [userMessage()] });
      await within400ms(entered.promise);
      if (interruption === "cancel") await handle.cancel("stop");
      const res = await within400ms(handle.result);
      assert.equal(res.status, interruption === "cancel" ? "cancelled" : "timed_out");
      assert.equal(store.saveCount, 0);
    }

    const barrierIn = deferred(), barrierOut = deferred();
    class StartBarrierStore extends CountingStore {
      override async append(event: AgentEvent): Promise<void> {
        await super.append(event);
        if (event.type === "tool.call.started") { barrierIn.resolve(); await barrierOut.promise; }
      }
    }
    const bStore = new StartBarrierStore();
    let bExecs = 0;
    const bHandle = await makeLoopRuntime({
      doStream: async () => toolCallResponse(),
      tools: doubleTool(() => { bExecs++; return { ok: true }; }, { risk: "write", idempotent: false }),
      store: bStore,
    }).run({ agentId: "test", threadId: "t-barrier", messages: [userMessage()] });
    await within400ms(barrierIn.promise);
    await bHandle.cancel("before execute");
    barrierOut.resolve();
    assert.equal((await within400ms(bHandle.result)).status, "cancelled");
    assert.deepEqual({ bExecs, saves: bStore.saveCount }, { bExecs: 0, saves: 0 });
  });
});

describe("Reasoning replay, wave-bound read concurrency, provider toolCallId projection, and steering", () => {
  it("replays reasoning within the active turn while isolating prior-turn chain-of-thought", async () => {
    const prompts: unknown[] = [];
    let calls = 0;
    const events: AgentEvent[] = [];
    const prior: UIMessage[] = [
      { id: "u0", role: "user", parts: [{ type: "text", text: "earlier" }] },
      { id: "a0", role: "assistant", parts: [{ type: "reasoning", text: "old-turn secret thought" }, { type: "text", text: "earlier reply" }] },
      userMessage("double 3"),
    ];
    const outcome = await runLoop(
      async (req) => {
        prompts.push(req.prompt);
        return ++calls === 1
          ? streamChunks([
              { type: "reasoning-start", id: "r1" }, { type: "reasoning-delta", id: "r1", delta: "step-1 internal thought" }, { type: "reasoning-end", id: "r1" },
              { type: "tool-call", toolCallId: "c1", toolName: "double", input: '{"value":3}', providerMetadata: { google: { thoughtSignature: "sig-1" } } },
            ], "tool-calls")
          : streamChunks([
              { type: "reasoning-start", id: "r2" }, { type: "reasoning-delta", id: "r2", delta: "step-2 final thought" }, { type: "reasoning-end", id: "r2" },
              ...textParts("6"),
            ], "stop");
      },
      { tools: doubleTool(() => ({ value: 6 })), def: { tools: ["double"] }, messages: prior, events },
    );
    assert.equal(outcome.text, "6");
    assert.deepEqual(events.filter((e) => e.type === "message.delta").map((e) => e.data.text), ["6"]);
    assert.equal(JSON.stringify(prompts).includes("old-turn secret thought"), false);
    assert.equal(JSON.stringify(prompts[1]).includes("step-1 internal thought"), true);
    assert.equal(JSON.stringify(prompts[1]).includes("sig-1"), true);
    assert.equal(outcome.messages[1]!.parts.some((p) => p.type === "reasoning" && p.text === "old-turn secret thought"), true);
    assert.equal(outcome.messages[3]!.parts[0]?.type, "reasoning");
  });

  it("executes contiguous auto-approved read+idempotent waves up to 4 concurrently, preserves call order, and stops at wave boundary", async () => {
    let active = 0, peak = 0, step = 0, prompted = 0;
    const order: string[] = [];
    const gates = Array.from({ length: 5 }, () => deferred());
    const fourRunning = deferred();
    const tools = new ToolRegistry([
      {
        metadata: { name: "fast_read", version: "1", risk: "read", timeoutMs: 2_000, idempotent: true },
        tool: tool({
          inputSchema: z.object({ index: z.number(), ask: z.boolean().optional() }),
          execute: async ({ index }) => {
            active += 1; peak = Math.max(peak, active); order.push(`read:${index}:start`);
            if (active === 4) fourRunning.resolve();
            await gates[index]?.promise;
            order.push(`read:${index}:end`); active -= 1;
            return { index };
          },
        }),
      },
      {
        metadata: { name: "write_item", version: "1", risk: "write", timeoutMs: 2_000, idempotent: false },
        tool: tool({ inputSchema: z.object({ value: z.string() }), execute: async ({ value }) => { assert.equal(active, 0); order.push(`write:${value}`); return { written: value }; } }),
      },
    ]);
    const events: AgentEvent[] = [];
    const pending = runLoop(
      async () => (++step > 1
        ? textResponse("all done")
        : streamChunks([
            ...Array.from({ length: 5 }, (_, i) => ({ type: "tool-call", toolCallId: `r-${i}`, toolName: "fast_read", input: JSON.stringify({ index: i }) })),
            { type: "tool-call", toolCallId: "r-ask", toolName: "fast_read", input: '{"index":0,"ask":true}' },
            { type: "tool-call", toolCallId: "w-1", toolName: "write_item", input: '{"value":"v1"}' },
            { type: "tool-call", toolCallId: "r-after", toolName: "fast_read", input: '{"index":0}' },
          ], "tool-calls")),
      {
        tools, def: { tools: ["fast_read", "write_item"] }, events,
        beforeToolExecute: async (call) => {
          if ((call.input as { ask?: boolean }).ask) {
            if (call.onlyAutoApprove) return { allow: false, reason: "approval_required", approvalRequired: true };
            assert.equal(active, 0);
            prompted++;
          }
          return { allow: true };
        },
      },
    );
    await fourRunning.promise;
    assert.equal(peak, 4);
    assert.deepEqual(order, ["read:0:start", "read:1:start", "read:2:start", "read:3:start"]);
    gates[2]!.resolve(); gates[1]!.resolve();
    await new Promise((r) => setTimeout(r, 15));
    gates[4]!.resolve(); gates[0]!.resolve(); gates[3]!.resolve();
    const outcome = await pending;
    assert.equal(outcome.stopReason, "completed");
    assert.deepEqual({ peak, prompted }, { peak: 4, prompted: 1 });
    assert.deepEqual(events.filter((e) => e.type === "tool.call.completed").map((e) => e.data.toolCallId), ["r-0", "r-1", "r-2", "r-3", "r-4", "r-ask", "w-1", "r-after"]);
    assert.ok(order.indexOf("write:v1") > order.indexOf("read:4:end"));

    const startedAfterStop: string[] = [];
    await assert.rejects(
      runLoop(
        async () => streamChunks(Array.from({ length: 4 }, (_, i) => ({ type: "tool-call", toolCallId: `s-${i}`, toolName: "fast_read", input: '{"index":0}' })), "tool-calls"),
        {
          tools, def: { tools: ["fast_read"] }, loopOpts: { maxConcurrentReadTools: 2 },
          emit: async (t, d) => { if (t === "tool.call.started") startedAfterStop.push((d as { toolCallId: string }).toolCallId); },
          beforeToolExecute: () => ({ allow: true }),
          afterToolCall: ({ toolCallId }) => (toolCallId === "s-1" ? { kind: "stop", message: "halt after wave 1" } : undefined),
        },
      ),
      /halt after wave 1/,
    );
    assert.deepEqual(startedAfterStop, ["s-0", "s-1"]);
  });

  it("projects unique 1-to-1 paired toolCallIds for split, incomplete, and duplicate tool calls without mutating transcripts", async () => {
    const longId = "call_00_ET_L6zPqw7oUDKg7bJoeWZu062899";
    const inputMessages: UIMessage[] = [
      { id: "u1", role: "user", parts: [{ type: "text", text: "first" }] },
      { id: "split-call", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "write_file", toolCallId: "fidelity-write", state: "input-available", input: { path: "a" } }] },
      { id: "split-result", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "write_file", toolCallId: "fidelity-write", state: "output-error", input: { path: "a" }, errorText: "TOOL_OUTCOME_UNKNOWN" }] },
      { id: "orphan-call", role: "assistant", parts: [{ type: "text", text: "checking..." }, { type: "dynamic-tool", toolName: "read_file", toolCallId: "dangling-1", state: "input-available", input: { path: "a" } }] },
      { id: "u2", role: "user", parts: [{ type: "text", text: "second" }] },
      { id: "dup-1", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "read_file", toolCallId: longId, state: "output-available", input: { path: "a" }, output: { ok: true } }] },
      { id: "u3", role: "user", parts: [{ type: "text", text: "third" }] },
      { id: "dup-2", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "read_file", toolCallId: longId, state: "output-available", input: { path: "b" }, output: { ok: true } }] },
    ];
    const snapshot = structuredClone(inputMessages);
    const seenIds = new Set<string>();
    await runLoop(async ({ prompt }) => {
      for (let i = 0; i < prompt.length; i++) {
        const msg = prompt[i]!;
        if (msg.role === "assistant" && Array.isArray(msg.content)) {
          const calls = msg.content.filter((p) => p.type === "tool-call");
          if (calls.length > 0) {
            const ids = calls.map((c) => c.toolCallId);
            for (const id of ids) { assert.equal(seenIds.has(id), false); assert.ok(id.length <= 40); seenIds.add(id); }
            const next = prompt[i + 1];
            assert.equal(next?.role, "tool");
            assert.deepEqual((next!.content as Array<{ type: string; toolCallId: string }>).filter((p) => p.type === "tool-result").map((p) => p.toolCallId), ids);
          }
        }
      }
      return textResponse("ok");
    }, { messages: inputMessages });
    assert.equal(seenIds.size, 3);
    assert.equal(seenIds.has("dangling-1"), false);
    assert.deepEqual(inputMessages, snapshot);
  });

  it("enforces safe-boundary steering across in-flight models, approvals, dispatched tools, start barriers, finish checks, budgets, and read waves", async () => {
    const steerResponse = (n = 0) =>
      streamChunks(n ? Array.from({ length: n }, (_, i) => ({ type: "tool-call", toolCallId: `call-${i}`, toolName: "change", input: '{"value":1}' })) : textParts("done"), n ? "tool-calls" : "stop");
    const makeSteerFixture = (opts: {
      first: () => Promise<ReturnType<typeof steerResponse>>;
      execute?: () => Promise<{ ok: boolean }>;
      beforeToolExecute?: BeforeToolExecute;
      beforeRunFinish?: BeforeRunFinish;
      maxSteps?: number;
      store?: InMemoryAgentStore;
    }) => {
      let calls = 0, effects = 0;
      const store = opts.store ?? new InMemoryAgentStore();
      const runtime = makeLoopRuntime({
        doStream: async () => (++calls === 1 ? opts.first() : steerResponse()),
        tools: new ToolRegistry([{ metadata: { name: "change", version: "1", risk: "write", idempotent: false, timeoutMs: 2000 }, tool: tool({ inputSchema: z.object({ value: z.number() }), execute: async () => { effects++; return opts.execute ? opts.execute() : { ok: true }; } }) }]),
        def: { tools: ["change"], limits: { maxSteps: opts.maxSteps ?? 4, totalTimeoutMs: 5000, stepTimeoutMs: 2000 } },
        store,
        ...(opts.beforeToolExecute ? { beforeToolExecute: opts.beforeToolExecute } : {}),
        ...(opts.beforeRunFinish ? { beforeRunFinish: opts.beforeRunFinish } : {}),
      });
      return {
        start: () => runtime.run({ agentId: "test", threadId: "thread", enableSteering: true, messages: [userMessage("change")] }),
        store, counts: () => ({ calls, effects }),
      };
    };

    const mIn = deferred(), mOut = deferred();
    const f1 = makeSteerFixture({ first: async () => { mIn.resolve(); await mOut.promise; return steerResponse(2); } });
    const h1 = await f1.start();
    await mIn.promise;
    assert.equal((await h1.steer!({ id: "s1", text: "append only" })).status, "accepted");
    mOut.resolve();
    assert.equal((await h1.result).status, "completed");
    assert.deepEqual(f1.counts(), { calls: 2, effects: 0 });
    const msgs1 = await f1.store.getMessages("thread");
    assert.deepEqual(msgs1[2]?.metadata, { source: "steer", memoryConsolidation: "exclude" });
    assert.equal((await convertToModelMessages(msgs1)).filter((m) => m.role === "tool").length, 1);

    const aIn = deferred();
    let revoked = false;
    const f2 = makeSteerFixture({
      first: async () => steerResponse(1),
      beforeToolExecute: (i) => { aIn.resolve(); return new Promise((_, rej) => i.steerSignal!.addEventListener("abort", () => { revoked = true; rej(i.steerSignal!.reason); }, { once: true })); },
    });
    const h2 = await f2.start();
    await aIn.promise;
    await h2.steer!({ id: "s1", text: "skip" });
    assert.equal((await h2.result).status, "completed");
    assert.deepEqual({ revoked, effects: f2.counts().effects }, { revoked: true, effects: 0 });

    const tIn = deferred(), tOut = deferred();
    const f3 = makeSteerFixture({ first: async () => steerResponse(2), execute: async () => { tIn.resolve(); await tOut.promise; return { ok: true }; } });
    const h3 = await f3.start();
    await tIn.promise;
    await h3.steer!({ id: "s1", text: "stop" });
    tOut.resolve();
    assert.equal((await h3.result).status, "completed");
    assert.deepEqual(f3.counts(), { calls: 2, effects: 1 });
    assert.equal((await f3.store.list(h3.runId)).filter((e) => e.type === "tool.call.superseded").length, 1);

    const bIn = deferred(), bOut = deferred();
    class SteerBarrierStore extends InMemoryAgentStore {
      override async append(e: AgentEvent) { if (e.type === "tool.call.started") { bIn.resolve(); await bOut.promise; } await super.append(e); }
    }
    const f4 = makeSteerFixture({ first: async () => steerResponse(1), store: new SteerBarrierStore() });
    const h4 = await f4.start();
    await bIn.promise;
    const ack4 = h4.steer!({ id: "s1", text: "no write" });
    bOut.resolve();
    await ack4;
    assert.equal((await h4.result).status, "completed");
    assert.equal(f4.counts().effects, 0);

    const finIn = deferred(), finOut = deferred();
    let finChecks = 0;
    const f5 = makeSteerFixture({
      first: async () => steerResponse(),
      beforeRunFinish: async () => { if (++finChecks === 1) { finIn.resolve(); await finOut.promise; } return { kind: "stop", reason: "delivered" }; },
    });
    const h5 = await f5.start();
    await finIn.promise;
    await h5.steer!({ id: "s1", text: "revise" });
    finOut.resolve();
    assert.equal((await h5.result).steps, 2);
    assert.deepEqual(await h5.steer!({ id: "late", text: "late" }), { id: "late", status: "not_applied", reason: "closed" });

    const budIn = deferred(), budOut = deferred();
    const f6 = makeSteerFixture({ maxSteps: 1, first: async () => { budIn.resolve(); await budOut.promise; return steerResponse(); } });
    const h6 = await f6.start();
    await budIn.promise;
    await h6.steer!({ id: "s1", text: "more" });
    budOut.resolve();
    await h6.result;
    assert.ok((await f6.store.list(h6.runId)).some((e) => e.type === "run.steer.not_applied" && e.data.reason === "budget_exhausted"));

    const canIn = deferred(), canOut = deferred();
    const f7 = makeSteerFixture({ first: async () => { canIn.resolve(); await canOut.promise; return steerResponse(1); } });
    const h7 = await f7.start();
    await canIn.promise;
    await h7.steer!({ id: "s1", text: "other" });
    await h7.cancel();
    canOut.resolve();
    assert.equal((await h7.result).status, "cancelled");
    assert.ok((await f7.store.list(h7.runId)).some((e) => e.type === "run.steer.not_applied" && e.data.reason === "cancelled"));

    const fourStarted = deferred(), releaseReads = deferred();
    let rCalls = 0, running = 0, dispatched = 0;
    const rStore = new InMemoryAgentStore();
    const rRuntime = makeLoopRuntime({
      store: rStore,
      def: { tools: ["read_item"] },
      doStream: async () => (++rCalls === 1
        ? streamChunks(Array.from({ length: 5 }, (_, i) => ({ type: "tool-call", toolCallId: `r-${i}`, toolName: "read_item", input: JSON.stringify({ i }) })), "tool-calls")
        : steerResponse()),
      tools: new ToolRegistry([{
        metadata: { name: "read_item", version: "1", risk: "read", idempotent: true, timeoutMs: 2000 },
        tool: tool({ inputSchema: z.object({ i: z.number() }), execute: async ({ i }) => { dispatched++; if (++running === 4) fourStarted.resolve(); await releaseReads.promise; running--; return { i }; } }),
      }]),
      beforeToolExecute: () => ({ allow: true }),
    });
    const rHandle = await rRuntime.run({ agentId: "test", threadId: "t-read-steer", enableSteering: true, messages: [userMessage()] });
    await fourStarted.promise;
    await rHandle.steer!({ id: "s-read", text: "stop reading" });
    releaseReads.resolve();
    assert.equal((await rHandle.result).status, "completed");
    assert.equal(dispatched, 4);
    const rEvents = await rStore.list(rHandle.runId);
    assert.deepEqual(rEvents.filter((e) => e.type === "tool.call.completed").map((e) => e.data.toolCallId), ["r-0", "r-1", "r-2", "r-3"]);
    assert.deepEqual(rEvents.filter((e) => e.type === "tool.call.superseded").map((e) => e.data.toolCallId), ["r-4"]);
  });
});
