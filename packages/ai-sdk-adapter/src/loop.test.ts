import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { APICallError, simulateReadableStream, tool, type UIMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import {
  AgentError,
  DefaultAgentRuntime,
  InMemoryAgentCatalog,
  InMemoryAgentStore,
  JsonlAgentStore,
  type AgentEvent,
  type BeforeToolExecute,
  type RunSteering,
} from "@serika/core";
import { AiSdkAgentLoop } from "./loop.js";
import { InMemoryModelRegistry, ToolRegistry } from "./registries.js";

const usage = {
  inputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 2, text: 2, reasoning: undefined },
};

const definition = {
  id: "test",
  version: "1",
  instructions: "Use tools",
  model: "test",
  tools: ["double", "increment"],
  limits: { maxSteps: 4, totalTimeoutMs: 5_000, stepTimeoutMs: 2_000 },
};

function userMessage(text = "calculate"): UIMessage {
  return { id: "user-1", role: "user", parts: [{ type: "text", text }] };
}

function textResponse(text: string) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start" as const, warnings: [] },
        { type: "text-start" as const, id: "text-1" },
        { type: "text-delta" as const, id: "text-1", delta: text },
        { type: "text-end" as const, id: "text-1" },
        {
          type: "finish" as const,
          finishReason: { unified: "stop" as const, raw: undefined },
          usage,
        },
      ],
    }),
  };
}

function finishResponse(finishReason: string, text = "") {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start" as const, warnings: [] },
        ...(text.length > 0
          ? [
              { type: "text-start" as const, id: "text-1" },
              { type: "text-delta" as const, id: "text-1", delta: text },
              { type: "text-end" as const, id: "text-1" },
            ]
          : []),
        {
          type: "finish" as const,
          finishReason: { unified: finishReason as never, raw: undefined },
          usage,
        },
      ],
    }),
  };
}

function toolCallResponse(finishReason: string) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start" as const, warnings: [] },
        {
          type: "tool-call" as const,
          toolCallId: "finish-check-call",
          toolName: "double",
          input: JSON.stringify({ value: 2 }),
        },
        {
          type: "finish" as const,
          finishReason: { unified: finishReason as never, raw: undefined },
          usage,
        },
      ],
    }),
  };
}

function multipleToolCallResponse(finishReason: string) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start" as const, warnings: [] },
        {
          type: "tool-call" as const,
          toolCallId: "first-call",
          toolName: "double",
          input: JSON.stringify({ value: 2 }),
        },
        {
          type: "tool-call" as const,
          toolCallId: "second-call",
          toolName: "double",
          input: JSON.stringify({ value: 3 }),
        },
        {
          type: "finish" as const,
          finishReason: { unified: finishReason as never, raw: undefined },
          usage,
        },
      ],
    }),
  };
}

function apiError(statusCode: number, isRetryable = statusCode >= 500) {
  return new APICallError({
    message: `HTTP ${statusCode}`,
    url: "https://model.test/v1/chat/completions",
    requestBodyValues: {},
    statusCode,
    isRetryable,
  });
}

function doubleTool(execute: () => Promise<{ value: number }> | { value: number }) {
  return new ToolRegistry([
    {
      metadata: {
        name: "double",
        version: "1",
        risk: "read",
        timeoutMs: 1_000,
        idempotent: true,
      },
      tool: tool({
        inputSchema: z.object({ value: z.number() }),
        outputSchema: z.object({ value: z.number() }),
        execute,
      }),
    },
  ]);
}

function createEmit(events: AgentEvent[]) {
  let eventId = 0;
  return async (type: AgentEvent["type"], data: unknown) => {
    events.push({
      id: `event-${++eventId}`,
      type,
      data,
      runId: "run",
      threadId: "thread",
      sequence: eventId,
      occurredAt: new Date(0).toISOString(),
    } as AgentEvent);
  };
}

describe("afterToolCall hook", () => {
  function fixture(afterToolCall: NonNullable<Parameters<AiSdkAgentLoop["execute"]>[0]["afterToolCall"]>, calls = 2) {
    let modelCalls = 0, executions = 0, ids = 0;
    const prompts: unknown[] = [], events: AgentEvent[] = [];
    const model = new MockLanguageModelV3({ doStream: async request => {
      prompts.push(request.prompt);
      if (modelCalls++ >= calls) return textResponse("done");
      return toolCallResponse("tool-calls");
    } });
    const loop = new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ test: model }),
      tools: doubleTool(() => { executions++; return { value: 4 }; }) });
    const run = () => loop.execute({ definition: { ...definition, tools: ["double"] }, messages: [userMessage()], signal: new AbortController().signal,
      generateId: () => `hook-message-${++ids}`, emit: createEmit(events), afterToolCall });
    return { run, prompts, events, counts: () => ({ modelCalls, executions }) };
  }

  it("sees only this Run's messages ending with the completed result, and feedback reaches only the next request", async () => {
    const seen: UIMessage[][] = [];
    const f = fixture(input => { seen.push(input.runMessages); return seen.length === 1 ? { kind: "feedback", text: "HOST_NOTE once" } : undefined; });
    const result = await f.run();
    assert.equal(result.text, "done");
    assert.equal(seen.length, 2);
    assert.ok(seen.every(messages => messages.every(message => message.id !== "user-1")));
    assert.deepEqual(seen[0]!.at(-1)!.parts.at(-1), { type: "dynamic-tool", toolName: "double", toolCallId: "finish-check-call", state: "output-available", input: { value: 2 }, output: { value: 4 } });
    assert.match(JSON.stringify(f.prompts[1]), /HOST_NOTE once/);
    assert.doesNotMatch(JSON.stringify([f.prompts[0], f.prompts[2]]), /HOST_NOTE/);
    assert.doesNotMatch(JSON.stringify([result.messages, f.events]), /HOST_NOTE/);
  });

  it("a stop decision ends the Run after the completed call without another model request", async () => {
    const f = fixture(() => ({ kind: "stop", message: "host stop" }));
    await assert.rejects(f.run(), error => error instanceof AgentError && error.data.code === "RUN_LIMIT_EXCEEDED" && error.data.message === "host stop");
    assert.deepEqual(f.counts(), { modelCalls: 1, executions: 1 });
    assert.equal(f.events.filter(event => event.type === "tool.call.completed").length, 1);
    assert.equal(f.events.filter(event => event.type === "tool.call.failed").length, 0);
  });

  it("a throwing hook or an invalid decision fails the Run as INTERNAL without replaying the tool", async () => {
    for (const hook of [() => { throw new Error("boom"); }, () => ({ kind: "feedback", text: " " }) as never, () => "stop" as never]) {
      const f = fixture(hook);
      await assert.rejects(f.run(), error => error instanceof AgentError && error.data.code === "INTERNAL");
      assert.deepEqual(f.counts(), { modelCalls: 1, executions: 1 });
    }
  });
});

class CountingStore extends InMemoryAgentStore {
  saveCount = 0;

  override async save(threadId: string, messages: UIMessage[]): Promise<void> {
    this.saveCount += 1;
    await super.save(threadId, messages);
  }
}

async function within400ms<T>(pending: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("still pending after 400ms")), 400);
    })]);
  } finally { clearTimeout(timer); }
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

for (const mode of ["request-hangs", "stream-hangs"] as const) {
  for (const stop of ["step-timeout", "total-timeout", "cancel"] as const) {
    it(`cancel wait Demo: ${mode} settles on ${stop} without provider cooperation`, async () => {
      const started = deferred<void>();
      const release = deferred<ReturnType<typeof toolCallResponse>>();
      let close = () => {}, calls = 0, executions = 0, approvals = 0;
      const events: AgentEvent[] = [];
      const model = new MockLanguageModelV3({ doStream: async () => {
        calls++;
        started.resolve();
        if (mode === "request-hangs") return release.promise;
        return { stream: new ReadableStream({ start(controller) {
          controller.enqueue({ type: "stream-start", warnings: [] });
          close = () => controller.close();
        } }) };
      } });
      const store = new CountingStore();
      const runtime = new DefaultAgentRuntime({
        catalog: new InMemoryAgentCatalog([{ ...definition, tools: ["double"], limits: {
          maxSteps: 4, stepTimeoutMs: stop === "step-timeout" ? 40 : 2_000,
          totalTimeoutMs: stop === "total-timeout" ? 100 : 5_000,
        } }]), store,
        loop: new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ test: model }),
          tools: doubleTool(() => { executions++; return { value: 4 }; }) }),
        beforeToolExecute: async () => { approvals++; return { allow: true }; },
      });
      const handle = await runtime.run({ agentId: "test", threadId: "cancel-wait", messages: [userMessage()] });
      const observed = (async () => { for await (const event of handle.events) events.push(event); })();
      try {
        await within400ms(started.promise);
        if (stop === "cancel") await handle.cancel("cancel wait Demo");
        const result = await within400ms(handle.result);
        await observed;
        assert.equal(result.status, stop === "step-timeout" ? "failed" : stop === "total-timeout" ? "timed_out" : "cancelled");
        assert.equal(result.error?.code, stop === "step-timeout" ? "MODEL_TIMEOUT" : stop === "total-timeout" ? "RUN_TIMEOUT" : "RUN_CANCELLED");
        const terminalEvents = events.length;
        release.resolve(toolCallResponse("tool-calls")); // A late request may still return a tool call.
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(events.length, terminalEvents, "late output cannot reopen the terminal Run");
        assert.equal(calls, 1);
        assert.equal(approvals, 0);
        assert.equal(executions, 0);
        assert.equal(store.saveCount, 0);
      } finally {
        await handle.cancel("fixture cleanup");
        release.resolve(toolCallResponse("tool-calls"));
        close();
        await handle.result;
        await observed;
      }
    });
  }
}

it("cancel wait Demo: a late next-step tool call never replays an already completed tool", async () => {
  const started = deferred<void>();
  const release = deferred<ReturnType<typeof toolCallResponse>>();
  let calls = 0, executions = 0, approvals = 0;
  const model = new MockLanguageModelV3({ doStream: async () => {
    if (++calls === 1) return toolCallResponse("tool-calls");
    started.resolve();
    return release.promise;
  } });
  const runtime = new DefaultAgentRuntime({ catalog: new InMemoryAgentCatalog([{ ...definition, tools: ["double"] }]),
    store: new CountingStore(), loop: new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ test: model }),
      tools: doubleTool(() => { executions++; return { value: 4 }; }) }),
    beforeToolExecute: async () => { approvals++; return { allow: true }; },
  });
  const handle = await runtime.run({ agentId: "test", threadId: "no-replay", messages: [userMessage()] });
  try {
    await within400ms(started.promise);
    await handle.cancel("cancel after completed tool");
    assert.equal((await within400ms(handle.result)).status, "cancelled");
    release.resolve(toolCallResponse("tool-calls"));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, 2);
    assert.equal(approvals, 1);
    assert.equal(executions, 1);
  } finally {
    await handle.cancel("fixture cleanup");
    release.resolve(toolCallResponse("tool-calls"));
    await handle.result;
  }
});

it("finish corrections keep the same loop, original tool confirmation and remaining step budget", async () => {
  const events: AgentEvent[] = [];
  let calls = 0, approvals = 0, executions = 0;
  const model = new MockLanguageModelV3({ doStream: async () => ++calls === 2 ? toolCallResponse("tool-calls") : textResponse("done") });
  const loop = new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ test: model }), tools: doubleTool(() => { executions++; return { value: 4 }; }) });
  let id = 0;
  const outcome = await loop.execute({ definition: { ...definition, tools: ["double"] }, messages: [userMessage()], signal: new AbortController().signal,
    generateId: () => `id-${++id}`, emit: createEmit(events),
    beforeToolExecute: async () => { approvals++; return { allow: true }; },
    beforeRunFinish: async input => input.corrections === 0 ? { kind: "continue", feedback: "Need a successful double tool receipt" } : { kind: "stop", reason: "delivered" },
  });
  assert.equal(calls, 3); assert.equal(approvals, 1); assert.equal(executions, 1);
  assert.deepEqual(outcome.completion, { reason: "delivered", corrections: 1 });
  assert.equal(outcome.messages.filter(message => message.role === "user").length, 1);
  assert.ok(events.every(event => event.runId === "run"));
  const bounded = await loop.execute({ definition: { ...definition, tools: ["double"], limits: { ...definition.limits, maxSteps: 1 } },
    messages: [userMessage()], signal: new AbortController().signal, generateId: () => `id-${++id}`, emit: createEmit([]),
    beforeRunFinish: async () => ({ kind: "continue", feedback: "missing" }),
  });
  assert.deepEqual(bounded.completion, { reason: "budget_exhausted", corrections: 0 });
});

it("cancellation interrupts an unfinished completion check without another model request", async () => {
  const abort = new AbortController(); let calls = 0;
  const loop = new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ test: new MockLanguageModelV3({ doStream: async () => { calls++; return textResponse("done"); } }) }), tools: doubleTool(() => ({ value: 4 })) });
  const pending = loop.execute({ definition: { ...definition, tools: ["double"] }, messages: [userMessage()], signal: abort.signal,
    generateId: () => "id", emit: createEmit([]), beforeRunFinish: async () => {
      abort.abort(new Error("cancel completion")); return await new Promise<never>(() => {});
    },
  });
  await assert.rejects(pending, /cancel completion/); assert.equal(calls, 1);
});

function waitForAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    signal.addEventListener("abort", () => reject(signal.reason), {
      once: true,
    });
  });
}

async function createPrecheckRuntime(options: {
  beforeToolExecute: BeforeToolExecute;
  threadId: string;
  totalTimeoutMs?: number;
}) {
  const committed: UIMessage[] = [
    { ...userMessage("remember this"), id: "old-user" },
    {
      id: "old-assistant",
      role: "assistant",
      parts: [{ type: "text", text: "I remember it." }],
    },
  ];
  const store = new CountingStore();
  await store.save(options.threadId, committed);
  store.saveCount = 0;

  let markHookStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    markHookStarted = resolve;
  });

  const modelCalls = { value: 0 };
  const executeCount = { value: 0 };
  const model = new MockLanguageModelV3({
    doStream: async () => {
      modelCalls.value += 1;
      return toolCallResponse("tool-calls");
    },
  });
  const runtime = new DefaultAgentRuntime({
    catalog: new InMemoryAgentCatalog([
      {
        ...definition,
        tools: ["double"],
        limits: {
          maxSteps: 2,
          totalTimeoutMs: options.totalTimeoutMs ?? 1_000,
          stepTimeoutMs: 500,
        },
      },
    ]),
    loop: new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools: doubleTool(() => {
        executeCount.value += 1;
        return { value: 4 };
      }),
    }),
    beforeToolExecute: async (input) => {
      markHookStarted();
      return options.beforeToolExecute(input);
    },
    store,
  });

  return { committed, executeCount, modelCalls, runtime, started, store };
}

describe("AiSdkAgentLoop", () => {
  it("does not call the model after cancellation during step setup", async () => {
    let modelCalls = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCalls += 1;
        return textResponse("unexpected");
      },
    });
    const controller = new AbortController();
    const execution = new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools: new ToolRegistry(),
    }).execute({
      definition: { ...definition, tools: [] },
      messages: [userMessage()],
      signal: controller.signal,
      generateId: () => "unused",
      emit: async (type) => {
        if (type === "step.started") controller.abort("before model");
      },
    });

    await assert.rejects(execution);
    assert.equal(modelCalls, 0);
  });

  it("retries a transient model request within the same step", async () => {
    let modelCalls = 0;
    const events: AgentEvent[] = [];
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCalls += 1;
        if (modelCalls === 1) throw apiError(503);
        return textResponse("recovered");
      },
    });

    const outcome = await new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools: new ToolRegistry(),
      modelRetryDelaysMs: [0],
    }).execute({
      definition: { ...definition, tools: [] },
      messages: [userMessage()],
      signal: new AbortController().signal,
      generateId: () => "assistant-1",
      emit: createEmit(events),
    });

    assert.equal(outcome.text, "recovered");
    assert.equal(modelCalls, 2);
    assert.deepEqual(
      events
        .filter((event) => event.type === "model.retry.scheduled")
        .map((event) => event.data),
      [{
        stepNumber: 1,
        nextAttempt: 2,
        maxAttempts: 2,
        delayMs: 0,
        error: {
          code: "MODEL_UNAVAILABLE",
          message: "Model service is temporarily unavailable",
          retryable: true,
          phase: "model",
        },
      }],
    );
  });

  it("does not retry a host-declared one-shot Agent even for an empty transient failure", async () => {
    let calls = 0;
    const events: AgentEvent[] = [];
    const model = new MockLanguageModelV3({ doStream: async () => { calls++; throw apiError(503); } });
    const loop = new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ test: model }), tools: new ToolRegistry(),
      modelRetryDelaysMs: [0, 0], modelRetryDisabledAgentIds: [definition.id] });
    await assert.rejects(loop.execute({ definition: { ...definition, tools: [], limits: { ...definition.limits, maxSteps: 1 } },
      messages: [userMessage()], signal: new AbortController().signal, generateId: () => "assistant-1", emit: createEmit(events),
    }), error => error instanceof AgentError && error.data.code === "MODEL_UNAVAILABLE");
    assert.equal(calls, 1);
    assert.equal(events.some(event => event.type === "model.retry.scheduled"), false);
  });

  it("keeps model retries disabled unless the caller opts in", async () => {
    let modelCalls = 0;
    const events: AgentEvent[] = [];
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCalls += 1;
        throw apiError(503);
      },
    });

    await assert.rejects(
      new AiSdkAgentLoop({
        models: new InMemoryModelRegistry({ test: model }),
        tools: new ToolRegistry(),
      }).execute({
        definition: { ...definition, tools: [] },
        messages: [userMessage()],
        signal: new AbortController().signal,
        generateId: () => "assistant-1",
        emit: createEmit(events),
      }),
      (error: unknown) =>
        error instanceof AgentError &&
        error.data.code === "MODEL_UNAVAILABLE",
    );
    assert.equal(modelCalls, 1);
    assert.equal(
      events.some((event) => event.type === "model.retry.scheduled"),
      false,
    );
  });

  it("retries a model request when the network error is nested in cause", async () => {
    let modelCalls = 0;
    const events: AgentEvent[] = [];
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCalls += 1;
        if (modelCalls === 1) {
          const networkError = Object.assign(new Error("dns lookup failed"), {
            code: "ENOTFOUND",
          });
          throw new Error("provider wrapper", { cause: networkError });
        }
        return textResponse("recovered");
      },
    });

    const outcome = await new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools: new ToolRegistry(),
      modelRetryDelaysMs: [0],
    }).execute({
      definition: { ...definition, tools: [] },
      messages: [userMessage()],
      signal: new AbortController().signal,
      generateId: () => "assistant-1",
      emit: createEmit(events),
    });

    assert.equal(outcome.text, "recovered");
    assert.equal(modelCalls, 2);
    assert.equal(
      (events.find((event) => event.type === "model.retry.scheduled")?.data as { error: { code: string } }).error.code,
      "MODEL_UNAVAILABLE",
    );
  });

  it("exhausts transient model retries at the configured attempt count", async () => {
    let modelCalls = 0;
    const events: AgentEvent[] = [];
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCalls += 1;
        throw apiError(503);
      },
    });

    await assert.rejects(
      new AiSdkAgentLoop({
        models: new InMemoryModelRegistry({ test: model }),
        tools: new ToolRegistry(),
        modelRetryDelaysMs: [0, 0],
      }).execute({
        definition: { ...definition, tools: [] },
        messages: [userMessage()],
        signal: new AbortController().signal,
        generateId: () => "assistant-1",
        emit: createEmit(events),
      }),
      (error: unknown) =>
        error instanceof AgentError && error.data.code === "MODEL_UNAVAILABLE",
    );

    assert.equal(modelCalls, 3);
    assert.equal(
      events.filter((event) => event.type === "model.retry.scheduled").length,
      2,
    );
  });

  it("does not retry authentication failures", async () => {
    let modelCalls = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCalls += 1;
        throw apiError(401, false);
      },
    });

    await assert.rejects(
      new AiSdkAgentLoop({
        models: new InMemoryModelRegistry({ test: model }),
        tools: new ToolRegistry(),
        modelRetryDelaysMs: [0, 0],
      }).execute({
        definition: { ...definition, tools: [] },
        messages: [userMessage()],
        signal: new AbortController().signal,
        generateId: () => "assistant-1",
        emit: async () => undefined,
      }),
      (error: unknown) =>
        error instanceof AgentError && error.data.code === "MODEL_AUTH",
    );
    assert.equal(modelCalls, 1);
  });

  it("does not retry forbidden responses", async () => {
    let modelCalls = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCalls += 1;
        throw apiError(403, false);
      },
    });

    await assert.rejects(
      new AiSdkAgentLoop({
        models: new InMemoryModelRegistry({ test: model }),
        tools: new ToolRegistry(),
        modelRetryDelaysMs: [0, 0],
      }).execute({
        definition: { ...definition, tools: [] },
        messages: [userMessage()],
        signal: new AbortController().signal,
        generateId: () => "assistant-1",
        emit: async () => undefined,
      }),
      (error: unknown) =>
        error instanceof AgentError && error.data.code === "MODEL_AUTH",
    );
    assert.equal(modelCalls, 1);
  });

  it("retries a rate-limited model request", async () => {
    let modelCalls = 0;
    const events: AgentEvent[] = [];
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCalls += 1;
        if (modelCalls === 1) throw apiError(429, true);
        return textResponse("recovered");
      },
    });

    const outcome = await new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools: new ToolRegistry(),
      modelRetryDelaysMs: [0],
    }).execute({
      definition: { ...definition, tools: [] },
      messages: [userMessage()],
      signal: new AbortController().signal,
      generateId: () => "assistant-1",
      emit: createEmit(events),
    });

    assert.equal(outcome.text, "recovered");
    assert.equal(modelCalls, 2);
    assert.equal(
      events.find((event) => event.type === "model.retry.scheduled")?.data.error.code,
      "MODEL_RATE_LIMIT",
    );
  });

  it("retries HTTP 408 and 502 as unavailable", async () => {
    for (const statusCode of [408, 502]) {
      let modelCalls = 0;
      const events: AgentEvent[] = [];
      const model = new MockLanguageModelV3({
        doStream: async () => {
          modelCalls += 1;
          if (modelCalls === 1) throw apiError(statusCode, true);
          return textResponse("recovered");
        },
      });

      const outcome = await new AiSdkAgentLoop({
        models: new InMemoryModelRegistry({ test: model }),
        tools: new ToolRegistry(),
        modelRetryDelaysMs: [0],
      }).execute({
        definition: { ...definition, tools: [] },
        messages: [userMessage()],
        signal: new AbortController().signal,
        generateId: () => "assistant-1",
        emit: createEmit(events),
      });

      assert.equal(outcome.text, "recovered", String(statusCode));
      assert.equal(modelCalls, 2, String(statusCode));
      assert.equal(
        events.find((event) => event.type === "model.retry.scheduled")?.data.error.code,
        "MODEL_UNAVAILABLE",
        String(statusCode),
      );
    }
  });

  it("does not retry HTTP 501 even when the SDK marks it retryable", async () => {
    let modelCalls = 0;
    const events: AgentEvent[] = [];
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCalls += 1;
        throw apiError(501, true);
      },
    });

    await assert.rejects(
      new AiSdkAgentLoop({
        models: new InMemoryModelRegistry({ test: model }),
        tools: new ToolRegistry(),
        modelRetryDelaysMs: [0, 0],
      }).execute({
        definition: { ...definition, tools: [] },
        messages: [userMessage()],
        signal: new AbortController().signal,
        generateId: () => "assistant-1",
        emit: createEmit(events),
      }),
      (error: unknown) =>
        error instanceof AgentError && error.data.code === "MODEL_BAD_RESPONSE",
    );
    assert.equal(modelCalls, 1);
    assert.equal(
      events.some((event) => event.type === "model.retry.scheduled"),
      false,
    );
  });

  it("does not retry HTTP 400 even when the SDK marks it retryable", async () => {
    let modelCalls = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCalls += 1;
        throw apiError(400, true);
      },
    });

    await assert.rejects(
      new AiSdkAgentLoop({
        models: new InMemoryModelRegistry({ test: model }),
        tools: new ToolRegistry(),
        modelRetryDelaysMs: [0, 0],
      }).execute({
        definition: { ...definition, tools: [] },
        messages: [userMessage()],
        signal: new AbortController().signal,
        generateId: () => "assistant-1",
        emit: async () => undefined,
      }),
      (error: unknown) =>
        error instanceof AgentError && error.data.code === "MODEL_BAD_RESPONSE",
    );
    assert.equal(modelCalls, 1);
  });

  it("retries a nested APICallError from the cause chain", async () => {
    let modelCalls = 0;
    const events: AgentEvent[] = [];
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCalls += 1;
        if (modelCalls === 1) {
          throw new Error("provider wrapper", { cause: apiError(503) });
        }
        return textResponse("recovered");
      },
    });

    const outcome = await new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools: new ToolRegistry(),
      modelRetryDelaysMs: [0],
    }).execute({
      definition: { ...definition, tools: [] },
      messages: [userMessage()],
      signal: new AbortController().signal,
      generateId: () => "assistant-1",
      emit: createEmit(events),
    });

    assert.equal(outcome.text, "recovered");
    assert.equal(modelCalls, 2);
    assert.equal(
      events.find((event) => event.type === "model.retry.scheduled")?.data.error.code,
      "MODEL_UNAVAILABLE",
    );
  });

  it("lets a progressing model response outlive the foreground inactivity timeout", async () => {
    const response = textResponse("done");
    const reader = response.stream.getReader();
    const model = new MockLanguageModelV3({ doStream: async () => ({ stream: new ReadableStream({
      async pull(controller) {
        await new Promise(resolve => setTimeout(resolve, 20));
        const part = await reader.read();
        if (part.done) controller.close();
        else controller.enqueue(part.value);
      },
      cancel: () => reader.cancel(),
    }) }) });
    const outcome = await new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ test: model }), tools: new ToolRegistry() }).execute({
      definition: { ...definition, tools: [], limits: { ...definition.limits, stepTimeoutMs: 40, modelIdleTimeoutMs: 100 } },
      messages: [userMessage()], signal: new AbortController().signal, generateId: () => "assistant-1", emit: createEmit([]),
    });
    assert.equal(outcome.text, "done");
  });

  it("does not let empty model deltas renew the foreground inactivity timeout", async () => {
    let interval: ReturnType<typeof setInterval>;
    const model = new MockLanguageModelV3({ doStream: async () => ({ stream: new ReadableStream({
      start(controller) {
        controller.enqueue({ type: "stream-start", warnings: [] });
        controller.enqueue({ type: "text-start", id: "text-1" });
        interval = setInterval(() => controller.enqueue({ type: "text-delta", id: "text-1", delta: "" }), 5);
      },
      cancel() { clearInterval(interval); },
    }) }) });
    try {
      await assert.rejects(new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ test: model }), tools: new ToolRegistry() }).execute({
        definition: { ...definition, tools: [], limits: { ...definition.limits, stepTimeoutMs: 2_000, modelIdleTimeoutMs: 40 } },
        messages: [userMessage()], signal: AbortSignal.timeout(400), generateId: () => "assistant-1", emit: createEmit([]),
      }), (error: unknown) => error instanceof AgentError && error.data.code === "MODEL_TIMEOUT");
    } finally { clearInterval(interval!); }
  });

  it("retries an empty model step timeout", async () => {
    let modelCalls = 0;
    const events: AgentEvent[] = [];
    const model = new MockLanguageModelV3({
      doStream: async ({ abortSignal }) => {
        modelCalls += 1;
        if (modelCalls === 1) {
          await new Promise<never>((_, reject) => {
            const fail = () => {
              reject(
                abortSignal?.reason ??
                  new DOMException("Model stream aborted", "AbortError"),
              );
            };
            if (abortSignal?.aborted) {
              fail();
              return;
            }
            abortSignal?.addEventListener("abort", fail, { once: true });
          });
        }
        return textResponse("recovered");
      },
    });

    const outcome = await new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools: new ToolRegistry(),
      modelRetryDelaysMs: [0],
    }).execute({
      definition: {
        ...definition,
        tools: [],
        limits: { ...definition.limits, stepTimeoutMs: 40 },
      },
      messages: [userMessage()],
      signal: new AbortController().signal,
      generateId: () => "assistant-1",
      emit: createEmit(events),
    });

    assert.equal(outcome.text, "recovered");
    assert.equal(modelCalls, 2);
    assert.equal(
      events.find((event) => event.type === "model.retry.scheduled")?.data.error.code,
      "MODEL_TIMEOUT",
    );
  });

  it("does not retry after a partial model output", async () => {
    let modelCalls = 0;
    const events: AgentEvent[] = [];
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCalls += 1;
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "stream-start" as const, warnings: [] },
              { type: "text-start" as const, id: "text-1" },
              { type: "text-delta" as const, id: "text-1", delta: "partial" },
              { type: "error" as const, error: apiError(503) },
            ],
          }),
        };
      },
    });

    await assert.rejects(
      new AiSdkAgentLoop({
        models: new InMemoryModelRegistry({ test: model }),
        tools: new ToolRegistry(),
        modelRetryDelaysMs: [0, 0],
      }).execute({
        definition: { ...definition, tools: [] },
        messages: [userMessage()],
        signal: new AbortController().signal,
        generateId: () => "assistant-1",
        emit: createEmit(events),
      }),
      (error: unknown) =>
        error instanceof AgentError && error.data.code === "MODEL_UNAVAILABLE",
    );
    assert.equal(modelCalls, 1);
    assert.ok(events.some((event) => event.type === "message.delta"));
    assert.equal(
      events.some((event) => event.type === "model.retry.scheduled"),
      false,
    );
  });

  it("does not retry after a tool call is requested", async () => {
    let modelCalls = 0;
    const events: AgentEvent[] = [];
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCalls += 1;
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "stream-start" as const, warnings: [] },
              {
                type: "tool-call" as const,
                toolCallId: "finish-check-call",
                toolName: "double",
                input: JSON.stringify({ value: 2 }),
              },
              { type: "error" as const, error: apiError(503) },
            ],
          }),
        };
      },
    });

    await assert.rejects(
      new AiSdkAgentLoop({
        models: new InMemoryModelRegistry({ test: model }),
        tools: doubleTool(() => ({ value: 4 })),
        modelRetryDelaysMs: [0, 0],
      }).execute({
        definition: { ...definition, tools: ["double"] },
        messages: [userMessage()],
        signal: new AbortController().signal,
        generateId: () => "assistant-1",
        emit: createEmit(events),
      }),
      (error: unknown) =>
        error instanceof AgentError && error.data.code === "MODEL_UNAVAILABLE",
    );
    assert.equal(modelCalls, 1);
    assert.ok(events.some((event) => event.type === "tool.call.requested"));
    assert.equal(
      events.some((event) => event.type === "model.retry.scheduled"),
      false,
    );
  });

  it("does not retry after a tool-input-start chunk", async () => {
    let modelCalls = 0;
    const events: AgentEvent[] = [];
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCalls += 1;
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "stream-start" as const, warnings: [] },
              {
                type: "tool-input-start" as const,
                id: "finish-check-call",
                toolName: "double",
              },
              { type: "error" as const, error: apiError(503) },
            ],
          }),
        };
      },
    });

    await assert.rejects(
      new AiSdkAgentLoop({
        models: new InMemoryModelRegistry({ test: model }),
        tools: doubleTool(() => ({ value: 4 })),
        modelRetryDelaysMs: [0, 0],
      }).execute({
        definition: { ...definition, tools: ["double"] },
        messages: [userMessage()],
        signal: new AbortController().signal,
        generateId: () => "assistant-1",
        emit: createEmit(events),
      }),
      (error: unknown) =>
        error instanceof AgentError && error.data.code === "MODEL_UNAVAILABLE",
    );
    assert.equal(modelCalls, 1);
    assert.equal(
      events.some((event) => event.type === "tool.call.requested"),
      false,
    );
    assert.equal(
      events.some((event) => event.type === "model.retry.scheduled"),
      false,
    );
  });

  it("stops before the next model attempt when cancelled during retry delay", async () => {
    let modelCalls = 0;
    const controller = new AbortController();
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCalls += 1;
        throw apiError(503);
      },
    });

    const execution = new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools: new ToolRegistry(),
      modelRetryDelaysMs: [10_000],
    }).execute({
      definition: { ...definition, tools: [] },
      messages: [userMessage()],
      signal: controller.signal,
      generateId: () => "assistant-1",
      emit: async (type) => {
        if (type === "model.retry.scheduled") controller.abort("cancel retry");
      },
    });

    await assert.rejects(
      execution,
      (error: unknown) =>
        error instanceof DOMException && error.name === "AbortError",
    );
    assert.equal(modelCalls, 1);
  });

  it("does not repeat a successful tool when the following model step retries", async () => {
    let modelCalls = 0;
    let executeCount = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCalls += 1;
        if (modelCalls === 1) return toolCallResponse("tool-calls");
        if (modelCalls === 2) throw apiError(503);
        return textResponse("done after tool");
      },
    });

    const outcome = await new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools: doubleTool(() => {
        executeCount += 1;
        return { value: 4 };
      }),
      modelRetryDelaysMs: [0],
    }).execute({
      definition: { ...definition, tools: ["double"], limits: { ...definition.limits, maxSteps: 3 } },
      messages: [userMessage()],
      signal: new AbortController().signal,
      generateId: () => `assistant-${modelCalls}`,
      emit: async () => undefined,
    });

    assert.equal(outcome.text, "done after tool");
    assert.equal(modelCalls, 3);
    assert.equal(executeCount, 1);
  });

  it("stops after an unknown outcome from a non-idempotent tool", async () => {
    let modelCalls = 0;
    let executeCount = 0;
    const events: AgentEvent[] = [];
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCalls += 1;
        return toolCallResponse("tool-calls");
      },
    });
    const tools = new ToolRegistry([
      {
        metadata: {
          name: "double",
          version: "1",
          risk: "external_side_effect",
          timeoutMs: 1_000,
          idempotent: false,
        },
        tool: tool({
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ ok: z.boolean() }),
          execute: async () => {
            executeCount += 1;
            throw new Error("connection lost after dispatch");
          },
        }),
      },
    ]);

    const outcome = await new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools,
    }).execute({
      definition: { ...definition, tools: ["double"] },
      messages: [userMessage()],
      signal: new AbortController().signal,
      generateId: () => "assistant-1",
      emit: createEmit(events),
    });
    assert.equal(outcome.stopReason, "failed");
    assert.ok(outcome.stopReason === "failed");
    assert.equal(outcome.error.code, "TOOL_OUTCOME_UNKNOWN");
    assert.match(JSON.stringify(outcome.messages), /TOOL_OUTCOME_UNKNOWN/);

    assert.equal(modelCalls, 1);
    assert.equal(executeCount, 1);
    assert.ok(
      events.some(
        (event) =>
          event.type === "tool.call.failed" &&
          event.data.error.code === "TOOL_OUTCOME_UNKNOWN",
      ),
    );
  });

  it("stops after a non-idempotent tool times out without a result", async () => {
    let modelCalls = 0;
    let executeCount = 0;
    const events: AgentEvent[] = [];
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCalls += 1;
        return toolCallResponse("tool-calls");
      },
    });
    const tools = new ToolRegistry([
      {
        metadata: {
          name: "double",
          version: "1",
          risk: "external_side_effect",
          timeoutMs: 10,
          idempotent: false,
        },
        tool: tool({
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ ok: z.boolean() }),
          execute: async () => {
            executeCount += 1;
            return new Promise<{ ok: boolean }>(() => undefined);
          },
        }),
      },
    ]);

    const outcome = await new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools,
    }).execute({
      definition: { ...definition, tools: ["double"] },
      messages: [userMessage()],
      signal: new AbortController().signal,
      generateId: () => "assistant-1",
      emit: createEmit(events),
    });
    assert.equal(outcome.stopReason, "failed");
    assert.ok(outcome.stopReason === "failed");
    assert.equal(outcome.error.code, "TOOL_OUTCOME_UNKNOWN");
    assert.match(JSON.stringify(outcome.messages), /TOOL_OUTCOME_UNKNOWN/);

    assert.equal(modelCalls, 1);
    assert.equal(executeCount, 1);
    assert.ok(
      events.some(
        (event) =>
          event.type === "tool.call.failed" &&
          event.data.error.code === "TOOL_OUTCOME_UNKNOWN" &&
          event.data.error.message.includes("timed out after 10ms"),
      ),
    );
  });

  it("does not execute later tool calls after an unknown outcome", async () => {
    const executed: string[] = [];
    const model = new MockLanguageModelV3({
      doStream: async () => multipleToolCallResponse("tool-calls"),
    });
    const tools = new ToolRegistry([
      {
        metadata: {
          name: "double",
          version: "1",
          risk: "external_side_effect",
          timeoutMs: 1_000,
          idempotent: false,
        },
        tool: tool({
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ ok: z.boolean() }),
          execute: async (_input, context) => {
            executed.push(context.toolCallId);
            throw new Error("connection lost after dispatch");
          },
        }),
      },
    ]);

    const outcome = await new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools,
    }).execute({
      definition: { ...definition, tools: ["double"] },
      messages: [userMessage()],
      signal: new AbortController().signal,
      generateId: () => "assistant-1",
      emit: async () => undefined,
    });
    assert.equal(outcome.stopReason, "failed");
    assert.ok(outcome.stopReason === "failed");
    assert.equal(outcome.error.code, "TOOL_OUTCOME_UNKNOWN");
    assert.match(JSON.stringify(outcome.messages), /TOOL_OUTCOME_UNKNOWN/);

    assert.deepEqual(executed, ["first-call"]);
  });

  it("keeps an explicit non-idempotent tool failure as a known result", async () => {
    let modelCalls = 0;
    let executeCount = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCalls += 1;
        if (modelCalls === 1) return toolCallResponse("tool-calls");
        return textResponse("reported failure");
      },
    });
    const tools = new ToolRegistry([
      {
        metadata: {
          name: "double",
          version: "1",
          risk: "external_side_effect",
          timeoutMs: 1_000,
          idempotent: false,
        },
        tool: tool({
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ ok: z.boolean() }),
          execute: async () => {
            executeCount += 1;
            return { ok: false };
          },
        }),
      },
    ]);

    const outcome = await new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools,
    }).execute({
      definition: { ...definition, tools: ["double"] },
      messages: [userMessage()],
      signal: new AbortController().signal,
      generateId: () => `assistant-${modelCalls}`,
      emit: async () => undefined,
    });

    assert.equal(outcome.text, "reported failure");
    assert.equal(modelCalls, 2);
    assert.equal(executeCount, 1);
  });

  it("prepares a cloned transcript for the model", async () => {
    let prepareCalls = 0;
    let modelPrompt: unknown;
    const model = new MockLanguageModelV3({
      doStream: async ({ prompt }) => {
        modelPrompt = prompt;
        return textResponse("prepared answer");
      },
    });
    const original = userMessage("original");
    const outcome = await new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools: new ToolRegistry(),
    }).execute({
      definition: { ...definition, tools: [] },
      messages: [original],
      context: { userId: "user-1" },
      signal: new AbortController().signal,
      generateId: () => "assistant-1",
      prepareModelContext: ({ messages, context }) => {
        prepareCalls += 1;
        assert.deepEqual(context, { userId: "user-1" });
        messages[0]!.parts = [{ type: "text", text: "prepared" }];
        return messages;
      },
      emit: async () => undefined,
    });

    assert.equal(prepareCalls, 1);
    assert.match(JSON.stringify(modelPrompt), /prepared/);
    assert.deepEqual(outcome.messages[0], original);
  });

  it("fails before the model when context preparation returns a non-array", async () => {
    let modelCalls = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCalls += 1;
        return textResponse("unexpected");
      },
    });

    await assert.rejects(
      new AiSdkAgentLoop({
        models: new InMemoryModelRegistry({ test: model }),
        tools: new ToolRegistry(),
      }).execute({
        definition: { ...definition, tools: [] },
        messages: [userMessage()],
        signal: new AbortController().signal,
        generateId: () => "unused",
        prepareModelContext: () => "invalid" as never,
        emit: async () => undefined,
      }),
      (error: unknown) =>
        error instanceof Error &&
        "data" in error &&
        (error as { data?: { code?: string } }).data?.code ===
          "CONTEXT_PREPARE_FAILED",
    );
    assert.equal(modelCalls, 0);
  });

  it("preserves a context preparation AgentError", async () => {
    const error = new AgentError({
      code: "CONTEXT_PREPARE_FAILED",
      message: "known preparation failure",
      retryable: false,
      phase: "runtime",
    });
    const model = new MockLanguageModelV3({
      doStream: async () => textResponse("unexpected"),
    });

    await assert.rejects(
      new AiSdkAgentLoop({
        models: new InMemoryModelRegistry({ test: model }),
        tools: new ToolRegistry(),
      }).execute({
        definition: { ...definition, tools: [] },
        messages: [userMessage()],
        signal: new AbortController().signal,
        generateId: () => "unused",
        prepareModelContext: () => {
          throw error;
        },
        emit: async () => undefined,
      }),
      (received: unknown) => received === error,
    );
  });

  it("stops waiting for context preparation when the run is aborted", async () => {
    let modelCalls = 0;
    let preparationStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      preparationStarted = resolve;
    });
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCalls += 1;
        return textResponse("unexpected");
      },
    });
    const controller = new AbortController();
    const execution = new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools: new ToolRegistry(),
    }).execute({
      definition: { ...definition, tools: [] },
      messages: [userMessage()],
      signal: controller.signal,
      generateId: () => "unused",
      prepareModelContext: async () => {
        preparationStarted();
        return new Promise<UIMessage[]>(() => undefined);
      },
      emit: async () => undefined,
    });

    await started;
    controller.abort("cancel context preparation");
    await assert.rejects(execution);
    assert.equal(modelCalls, 0);
  });

  it("allows an empty response with a normal stop finish reason", async () => {
    const model = new MockLanguageModelV3({
      doStream: async () => finishResponse("stop"),
    });

    const outcome = await new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools: new ToolRegistry(),
    }).execute({
      definition: { ...definition, tools: [] },
      messages: [userMessage()],
      signal: new AbortController().signal,
      generateId: () => "assistant-1",
      emit: async () => undefined,
    });

    assert.equal(outcome.text, "");
    assert.equal(outcome.stopReason, "completed");
  });

  it("rejects inconsistent and unsupported finish reasons before tool execution", async () => {
    const cases = [
      { finishReason: "tool-calls", response: () => finishResponse("tool-calls") },
      { finishReason: "stop", response: () => toolCallResponse("stop") },
      { finishReason: "content-filter", response: () => finishResponse("content-filter") },
      { finishReason: "error", response: () => finishResponse("error") },
      { finishReason: "other", response: () => finishResponse("other") },
      { finishReason: "unrecognized", response: () => finishResponse("unrecognized") },
    ];

    for (const testCase of cases) {
      let modelCalls = 0;
      let executeCount = 0;
      let beforeToolCalls = 0;
      const events: AgentEvent[] = [];
      const model = new MockLanguageModelV3({
        doStream: async () => {
          modelCalls += 1;
          return testCase.response();
        },
      });

      await assert.rejects(
        new AiSdkAgentLoop({
          models: new InMemoryModelRegistry({ test: model }),
          tools: doubleTool(() => {
            executeCount += 1;
            return { value: 4 };
          }),
        }).execute({
          definition: { ...definition, tools: ["double"] },
          messages: [userMessage()],
          signal: new AbortController().signal,
          generateId: () => "assistant-1",
          beforeToolExecute: () => {
            beforeToolCalls += 1;
            return { allow: true };
          },
          emit: createEmit(events),
        }),
        (error: unknown) =>
          error instanceof AgentError &&
          error.data.code === "MODEL_BAD_RESPONSE" &&
          error.message.includes(testCase.finishReason),
      );

      assert.equal(modelCalls, 1, testCase.finishReason);
      assert.equal(executeCount, 0, testCase.finishReason);
      assert.equal(beforeToolCalls, 0, testCase.finishReason);
      assert.ok(
        events.some(
          (event) =>
            event.type === "step.completed" &&
            event.data.finishReason === testCase.finishReason,
        ),
        testCase.finishReason,
      );
      assert.equal(
        events.some((event) => event.type === "tool.call.started"),
        false,
        testCase.finishReason,
      );
    }
  });

  it("does not execute a legal tool call when the model output is truncated", async () => {
    let executeCount = 0;
    let beforeToolCalls = 0;
    const events: AgentEvent[] = [];
    const model = new MockLanguageModelV3({
      doStream: async () => toolCallResponse("length"),
    });

    await assert.rejects(
      new AiSdkAgentLoop({
        models: new InMemoryModelRegistry({ test: model }),
        tools: doubleTool(() => {
          executeCount += 1;
          return { value: 4 };
        }),
      }).execute({
        definition: { ...definition, tools: ["double"] },
        messages: [userMessage()],
        signal: new AbortController().signal,
        generateId: () => "assistant-1",
        emit: createEmit(events),
        beforeToolExecute: () => {
          beforeToolCalls += 1;
          return { allow: true };
        },
      }),
      (error: unknown) =>
        error instanceof AgentError &&
        error.data.code === "MODEL_BAD_RESPONSE" &&
        error.message.includes("finishReason: length") &&
        error.message.includes("1 tool call(s)"),
    );

    assert.equal(executeCount, 0);
    assert.equal(beforeToolCalls, 0);
    assert.equal(
      events.some((event) => event.type === "tool.call.started"),
      false,
    );
    assert.ok(
      events.some(
        (event) =>
          event.type === "step.completed" && event.data.finishReason === "length",
      ),
    );
  });

  it("owns the model-tool-model loop and executes multiple calls sequentially", async () => {
    let modelCall = 0;
    let prepareCalls = 0;
    const modelPrompts: unknown[] = [];
    const executionOrder: string[] = [];
    const model = new MockLanguageModelV3({
      doStream: async (options) => {
        modelCall += 1;
        modelPrompts.push(options.prompt);
        if (modelCall === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "stream-start" as const, warnings: [] },
                {
                  type: "tool-call" as const,
                  toolCallId: "call-double",
                  toolName: "double",
                  input: JSON.stringify({ value: 20 }),
                },
                {
                  type: "tool-call" as const,
                  toolCallId: "call-increment",
                  toolName: "increment",
                  input: JSON.stringify({ value: 41 }),
                },
                {
                  type: "finish" as const,
                  finishReason: { unified: "tool-calls" as const, raw: undefined },
                  usage,
                },
              ],
            }),
          };
        }
        return textResponse("42");
      },
    });
    const double = tool({
      title: "Double a number",
      inputSchema: z.object({ value: z.number() }),
      outputSchema: z.object({ value: z.number() }),
      execute: async ({ value }) => {
        executionOrder.push("double:start");
        await Promise.resolve();
        executionOrder.push("double:end");
        return { value: value * 2 };
      },
    });
    const increment = tool({
      inputSchema: z.object({ value: z.number() }),
      outputSchema: z.object({ value: z.number() }),
      execute: async ({ value }) => {
        executionOrder.push("increment:start");
        await Promise.resolve();
        executionOrder.push("increment:end");
        return { value: value + 1 };
      },
    });
    const tools = new ToolRegistry([
      {
        metadata: {
          name: "double",
          version: "1",
          risk: "read",
          timeoutMs: 1_000,
          idempotent: true,
        },
        tool: double,
      },
      {
        metadata: {
          name: "increment",
          version: "1",
          risk: "read",
          timeoutMs: 1_000,
          idempotent: true,
        },
        tool: increment,
      },
    ]);
    const modelDefinition = tools.definitions(definition.tools).double!;
    assert.equal("execute" in modelDefinition, false);
    assert.equal(modelDefinition.title, "Double a number");

    const events: AgentEvent[] = [];
    let messageId = 0;
    const outcome = await new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools,
    }).execute({
      definition,
      messages: [userMessage()],
      signal: new AbortController().signal,
      generateId: () => `assistant-${++messageId}`,
      prepareModelContext: ({ messages }) => {
        prepareCalls += 1;
        return messages;
      },
      emit: createEmit(events),
    });

    assert.equal(outcome.text, "42");
    assert.equal(outcome.steps, 2);
    assert.equal(outcome.messages.length, 3);
    assert.deepEqual(executionOrder, [
      "double:start",
      "double:end",
      "increment:start",
      "increment:end",
    ]);
    assert.equal(modelCall, 2);
    assert.equal(prepareCalls, 2);
    assert.match(JSON.stringify(modelPrompts[1]), /"role":"tool"/);
    assert.match(JSON.stringify(modelPrompts[1]), /"value":40/);
    assert.ok(events.some((event) => event.type === "tool.call.completed"));
    assert.deepEqual(outcome.usage, {
      inputTokens: 6,
      outputTokens: 4,
      totalTokens: 10,
    });
  });

  it("feeds the SDK-marked invalid tool input back without executing the tool", async () => {
    let modelCall = 0;
    let executeCount = 0;
    let beforeToolCalls = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCall += 1;
        if (modelCall === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "stream-start" as const, warnings: [] },
                {
                  type: "tool-call" as const,
                  toolCallId: "bad-call",
                  toolName: "double",
                  input: JSON.stringify({ value: "not-a-number" }),
                },
                {
                  type: "finish" as const,
                  finishReason: { unified: "tool-calls" as const, raw: undefined },
                  usage,
                },
              ],
            }),
          };
        }
        return textResponse("Please provide a number.");
      },
    });
    const tools = new ToolRegistry([
      {
        metadata: {
          name: "double",
          version: "1",
          risk: "read",
          timeoutMs: 1_000,
          idempotent: true,
        },
        tool: tool({
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ value: z.number() }),
          execute: async ({ value }) => {
            executeCount += 1;
            return { value: value * 2 };
          },
        }),
      },
    ]);
    const events: AgentEvent[] = [];
    const outcome = await new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools,
    }).execute({
      definition: { ...definition, tools: ["double"] },
      messages: [userMessage()],
      signal: new AbortController().signal,
      generateId: () => `message-${modelCall}`,
      beforeToolExecute: () => {
        beforeToolCalls += 1;
        return { allow: true };
      },
      emit: createEmit(events),
    });

    assert.equal(executeCount, 0);
    assert.equal(beforeToolCalls, 0);
    assert.equal(modelCall, 2);
    assert.equal(outcome.steps, 2);
    assert.match(JSON.stringify(outcome.messages), /TOOL_INVALID_INPUT/);
    assert.match(JSON.stringify(outcome.messages), /value: invalid type/);
    assert.match(JSON.stringify(outcome.messages), /No tool was executed/);
    assert.ok(
      events.some(
        (event) =>
          event.type === "tool.call.failed" &&
          event.data.error.code === "TOOL_INVALID_INPUT",
      ),
    );
  });

  it("lets the model correct a case-sensitive argument without bypassing approval or replaying the invalid call", async () => {
    let modelCall = 0;
    let executeCount = 0;
    let approvals = 0;
    const model = new MockLanguageModelV3({
      doStream: async (params) => {
        modelCall += 1;
        if (modelCall === 2) {
          assert.match(JSON.stringify(params.prompt), /value: required/);
        }
        if (modelCall === 3) return textResponse("4");
        return { stream: simulateReadableStream({ chunks: [
          { type: "stream-start" as const, warnings: [] },
          { type: "tool-call" as const, toolCallId: modelCall === 1 ? "invalid" : "corrected",
            toolName: "double", input: JSON.stringify(modelCall === 1 ? { Value: 2 } : { value: 2 }) },
          { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: undefined }, usage },
        ] }) };
      },
    });
    const events: AgentEvent[] = [];
    const outcome = await new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools: new ToolRegistry([{
        metadata: { name: "double", version: "1", risk: "write", timeoutMs: 1_000, idempotent: false },
        tool: tool({ inputSchema: z.object({ value: z.number() }), execute: ({ value }) => {
          executeCount += 1; return { value: value * 2 };
        } }),
      }]),
    }).execute({
      definition: { ...definition, tools: ["double"] }, messages: [userMessage()],
      signal: new AbortController().signal, generateId: () => `message-${modelCall}`,
      beforeToolExecute: (call) => {
        approvals += 1;
        assert.equal(call.toolCallId, "corrected");
        assert.deepEqual(call.input, { value: 2 });
        return { allow: true };
      },
      emit: createEmit(events),
    });
    assert.equal(modelCall, 3);
    assert.equal(executeCount, 1);
    assert.equal(approvals, 1);
    assert.equal(outcome.text, "4");
    assert.ok(events.some((event) => event.type === "tool.call.failed" && event.data.toolCallId === "invalid"));
    assert.equal(events.filter((event) => event.type === "tool.call.started").length, 1);
  });

  for (const scenario of [
    { name: "wrong kind with text present", input: '{"text":"PRIVATE_TEXT","kind":"PRIVATE_VALUE"}', expected: /kind: invalid value/, validateCount: 0 },
    { name: "wrong sourceQuote type", input: '{"text":"PRIVATE_TEXT","sourceQuote":42}', expected: /sourceQuote: invalid type/, validateCount: 0 },
    { name: "missing text", input: '{"kind":"preference"}', expected: /text: required/, validateCount: 0 },
    { name: "root field combination", input: '{"text":"PRIVATE_TEXT","sourceQuote":"PRIVATE_QUOTE"}', expected: /Field combination or object constraints failed/, validateCount: 1 },
    { name: "malformed JSON", input: '{"text":"PRIVATE_TEXT",', expected: /Invalid JSON arguments/, validateCount: 0 },
    { name: "untrusted field name", input: '{"text":"PRIVATE_TEXT","PRIVATE_FIELD":"PRIVATE_VALUE"}', expected: /Field combination or object constraints failed/, validateCount: 0 },
  ]) {
    it(`invalid-input diagnostic: ${scenario.name} without leaking input or revalidating`, async () => {
      let modelCalls = 0;
      let validations = 0;
      let executions = 0;
      let approvals = 0;
      const events: AgentEvent[] = [];
      const model = new MockLanguageModelV3({ doStream: async () => {
        if (++modelCalls > 1) return textResponse("Please correct the arguments.");
        return { stream: simulateReadableStream({ chunks: [
          { type: "stream-start" as const, warnings: [] },
          { type: "tool-call" as const, toolCallId: "invalid", toolName: "remember", input: scenario.input },
          { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: undefined }, usage },
        ] }) };
      } });
      const inputSchema = z.object({ text: z.string(), kind: z.enum(["preference", "fact"]).optional(),
        sourceQuote: z.string().optional(), sourceMessageId: z.string().optional() }).strict().superRefine(async (value, ctx) => {
        validations++;
        if ((value.sourceQuote === undefined) !== (value.sourceMessageId === undefined)) {
          ctx.addIssue({ code: "custom", message: `PRIVATE_VALIDATION_MESSAGE ${value.text}` });
        }
      });
      await new AiSdkAgentLoop({
        models: new InMemoryModelRegistry({ test: model }),
        tools: new ToolRegistry([{
          metadata: { name: "remember", version: "1", risk: "write", timeoutMs: 1_000, idempotent: false },
          tool: tool({ inputSchema, execute: () => { executions++; return { ok: true }; } }),
        }]),
      }).execute({
        definition: { ...definition, tools: ["remember"] }, messages: [userMessage()],
        signal: new AbortController().signal, generateId: () => `message-${modelCalls}`,
        beforeToolExecute: () => { approvals++; return { allow: true }; }, emit: createEmit(events),
      });
      const failure = events.find(event => event.type === "tool.call.failed");
      assert.ok(failure?.type === "tool.call.failed");
      assert.equal(failure.data.error.code, "TOOL_INVALID_INPUT");
      assert.match(failure.data.error.message, scenario.expected);
      assert.match(failure.data.error.message, /No tool was executed/);
      assert.doesNotMatch(JSON.stringify(failure), /PRIVATE_|Required fields/);
      assert.equal(executions, 0);
      assert.equal(approvals, 0);
      assert.equal(validations, scenario.validateCount, "diagnostics must reuse the SDK validation result");
      assert.equal(modelCalls, 2);
    });
  }

  it("feeds a tool execution error back to the model and continues", async () => {
    let modelCall = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCall += 1;
        if (modelCall === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "stream-start" as const, warnings: [] },
                {
                  type: "tool-call" as const,
                  toolCallId: "failed-call",
                  toolName: "double",
                  input: JSON.stringify({ value: 2 }),
                },
                {
                  type: "finish" as const,
                  finishReason: { unified: "tool-calls" as const, raw: undefined },
                  usage,
                },
              ],
            }),
          };
        }
        return textResponse("The tool failed.");
      },
    });
    const tools = new ToolRegistry([
      {
        metadata: {
          name: "double",
          version: "1",
          risk: "read",
          timeoutMs: 1_000,
          idempotent: true,
        },
        tool: tool({
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ value: z.number() }),
          execute: async () => {
            throw new Error("private tool failure");
          },
        }),
      },
    ]);
    const events: AgentEvent[] = [];
    const outcome = await new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools,
    }).execute({
      definition: { ...definition, tools: ["double"] },
      messages: [userMessage()],
      signal: new AbortController().signal,
      generateId: () => `message-${modelCall}`,
      emit: createEmit(events),
    });

    assert.equal(outcome.text, "The tool failed.");
    assert.match(JSON.stringify(outcome.messages), /TOOL_EXECUTION_FAILED/);
    assert.doesNotMatch(JSON.stringify(outcome.messages), /private tool failure/);
    assert.ok(
      events.some(
        (event) =>
          event.type === "tool.call.failed" &&
          event.data.error.code === "TOOL_EXECUTION_FAILED",
      ),
    );
  });

  it("fails the run when an idempotent tool throws CONTEXT_PREPARE_FAILED", async () => {
    let modelCall = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCall += 1;
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "stream-start" as const, warnings: [] },
              {
                type: "tool-call" as const,
                toolCallId: "oversized-call",
                toolName: "double",
                input: JSON.stringify({ value: 2 }),
              },
              {
                type: "finish" as const,
                finishReason: { unified: "tool-calls" as const, raw: undefined },
                usage,
              },
            ],
          }),
        };
      },
    });
    const tools = new ToolRegistry([
      {
        metadata: {
          name: "double",
          version: "1",
          risk: "read",
          timeoutMs: 1_000,
          idempotent: true,
        },
        tool: tool({
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ value: z.number() }),
          execute: async () => {
            throw new AgentError({
              code: "CONTEXT_PREPARE_FAILED",
              message: "Selected conversation exceeds the consolidation input limit",
              retryable: false,
              phase: "runtime",
            });
          },
        }),
      },
    ]);

    await assert.rejects(
      new AiSdkAgentLoop({
        models: new InMemoryModelRegistry({ test: model }),
        tools,
      }).execute({
        definition: { ...definition, tools: ["double"] },
        messages: [userMessage()],
        signal: new AbortController().signal,
        generateId: () => `message-${modelCall}`,
        emit: createEmit([]),
      }),
      (error: unknown) =>
        error instanceof AgentError &&
        error.data.code === "CONTEXT_PREPARE_FAILED",
    );
    assert.equal(modelCall, 1);
  });

  it("returns declared unavailable-tool errors through real model conversion within the original step budget", async () => {
    const feedback = "This tool is unavailable in the current Run state; no operation was dispatched.";
    for (const scenario of ["continue", "budget", "missing", "__proto__"]) {
      let modelCalls = 0, prechecks = 0, executions = 0, afterCalls = 0;
      const events: AgentEvent[] = [];
      const model = new MockLanguageModelV3({
        doStream: async options => {
          modelCalls++;
          assert.equal(options.tools?.length ?? 0, 0);
          if (modelCalls === 2) {
            const results = options.prompt.flatMap(message => message.role === "tool" ? message.content : []);
            assert.ok(results.some(part => part.type === "tool-result" && part.toolName === "removed" &&
              part.output.type === "error-text" && part.output.value.includes(feedback)), "converted error must reach the next request without restoring the schema");
            if (scenario === "continue") return textResponse("Continued without dispatch.");
          }
          return {
            stream: simulateReadableStream({ chunks: [
              { type: "stream-start" as const, warnings: [] },
              { type: "tool-call" as const, toolCallId: `unavailable-${modelCalls}`,
                toolName: scenario === "missing" || scenario === "__proto__" ? scenario : "removed", input: "{}" },
              { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: undefined }, usage },
            ] }),
          };
        },
      });
      const tools = new ToolRegistry([{ metadata: { name: "removed", version: "1", risk: "external_side_effect", idempotent: false, timeoutMs: 1000 },
        tool: tool({ inputSchema: z.object({}), execute: () => { executions++; return "unexpected"; } }) }]);
      const run = new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ test: model }), tools }).execute({
        definition: Object.assign({ ...definition, tools: [], limits: { ...definition.limits, maxSteps: 2 } },
          { unavailableToolFeedback: { removed: feedback } }),
        messages: [userMessage()], signal: new AbortController().signal, generateId: () => `assistant-${modelCalls}`,
        beforeToolExecute: () => { prechecks++; return { allow: true }; },
        afterToolCall: () => { afterCalls++; return undefined; }, emit: createEmit(events),
      });
      if (scenario === "continue") {
        const result = await run;
        assert.equal(result.stopReason, "completed");
        assert.equal(result.steps, 2);
        assert.equal(result.text, "Continued without dispatch.");
        assert.equal(JSON.stringify(result.messages).includes("TOOL_NOT_FOUND"), false);
      } else {
        await assert.rejects(run, (error: unknown) => error instanceof AgentError &&
          error.data.code === (scenario === "budget" ? "RUN_LIMIT_EXCEEDED" : "TOOL_NOT_FOUND"));
      }
      if (scenario === "continue" || scenario === "budget") {
        const failed = events.filter(event => event.type === "tool.call.failed");
        assert.ok(failed.length > 0);
        assert.ok(failed.every(event => event.type === "tool.call.failed" && event.data.error.code === "TOOL_SOFT_REJECTED" &&
          event.data.error.message === feedback));
      }
      assert.equal(modelCalls, scenario === "continue" || scenario === "budget" ? 2 : 1);
      assert.equal(prechecks, 0); assert.equal(executions, 0); assert.equal(afterCalls, 0);
      assert.equal(events.filter(event => event.type === "tool.call.started").length, 0);
      assert.equal(events.filter(event => event.type === "tool.call.failed").length,
        scenario === "continue" ? 1 : scenario === "budget" ? 2 : 0);
    }
  });

  it("fails an unknown tool without calling the precheck", async () => {
    let modelCalls = 0;
    let beforeToolCalls = 0;
    const events: AgentEvent[] = [];
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCalls += 1;
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "stream-start" as const, warnings: [] },
              {
                type: "tool-call" as const,
                toolCallId: "unknown-call",
                toolName: "missing",
                input: JSON.stringify({ value: 2 }),
              },
              {
                type: "finish" as const,
                finishReason: { unified: "tool-calls" as const, raw: undefined },
                usage,
              },
            ],
          }),
        };
      },
    });

    await assert.rejects(
      new AiSdkAgentLoop({
        models: new InMemoryModelRegistry({ test: model }),
        tools: new ToolRegistry(),
      }).execute({
        definition: { ...definition, tools: [] },
        messages: [userMessage()],
        signal: new AbortController().signal,
        generateId: () => "assistant-1",
        beforeToolExecute: () => {
          beforeToolCalls += 1;
          return { allow: true };
        },
        emit: createEmit(events),
      }),
      (error: unknown) =>
        error instanceof AgentError && error.data.code === "TOOL_NOT_FOUND",
    );

    assert.equal(modelCalls, 1);
    assert.equal(beforeToolCalls, 0);
    assert.equal(
      events.some((event) => event.type === "tool.call.started"),
      false,
    );
  });

  it("runs the precheck on a cloned input and passes through context", async () => {
    let modelCall = 0;
    let executeInput: unknown;
    let hookInput: unknown;
    let hookDefinition: unknown;
    let hookContext: unknown;
    let hookToolName: string | undefined;
    let hookToolCallId: string | undefined;
    let hookSignal: AbortSignal | undefined;
    const context = { userId: "user-1" };
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCall += 1;
        if (modelCall === 1) return toolCallResponse("tool-calls");
        return textResponse("allowed");
      },
    });
    const tools = new ToolRegistry([
      {
        metadata: {
          name: "double",
          version: "1",
          risk: "read",
          timeoutMs: 1_000,
          idempotent: true,
        },
        tool: tool({
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ value: z.number() }),
          execute: async (input) => {
            executeInput = input;
            return { value: input.value * 2 };
          },
        }),
      },
    ]);
    const runDefinition = { ...definition, tools: ["double"] };
    const events: AgentEvent[] = [];
    const outcome = await new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools,
    }).execute({
      definition: runDefinition,
      messages: [userMessage()],
      context,
      signal: new AbortController().signal,
      generateId: () => `message-${modelCall}`,
      beforeToolExecute: (input) => {
        hookInput = input.input;
        hookDefinition = input.definition;
        hookContext = input.context;
        hookToolName = input.toolName;
        hookToolCallId = input.toolCallId;
        hookSignal = input.signal;
        (input.input as { value: number }).value = 99;
        return { allow: true };
      },
      emit: createEmit(events),
    });

    assert.equal((hookInput as { value: number }).value, 99);
    assert.deepEqual(executeInput, { value: 2 });
    assert.equal(hookDefinition, runDefinition);
    assert.equal(hookContext, context);
    assert.equal(hookToolName, "double");
    assert.equal(hookToolCallId, "finish-check-call");
    assert.equal(hookSignal?.aborted, false);
    const toolPart = outcome.messages
      .flatMap((message) => message.parts)
      .find((part) => part.type === "dynamic-tool");
    assert.equal(toolPart?.type, "dynamic-tool");
    if (toolPart?.type === "dynamic-tool") {
      assert.deepEqual(toolPart.input, { value: 2 });
      assert.deepEqual(toolPart.output, { value: 4 });
    }
  });

  it("denies a tool call as a tool result and continues the loop", async () => {
    let modelCall = 0;
    let executeCount = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCall += 1;
        if (modelCall === 1) return toolCallResponse("tool-calls");
        return textResponse("I could not use that tool.");
      },
    });
    const events: AgentEvent[] = [];
    const outcome = await new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools: doubleTool(async () => {
        executeCount += 1;
        return { value: 4 };
      }),
    }).execute({
      definition: { ...definition, tools: ["double"] },
      messages: [userMessage()],
      signal: new AbortController().signal,
      generateId: () => `message-${modelCall}`,
      beforeToolExecute: () => ({ allow: false, reason: "not permitted" }),
      emit: createEmit(events),
    });

    assert.equal(modelCall, 2);
    assert.equal(executeCount, 0);
    assert.equal(outcome.text, "I could not use that tool.");
    assert.match(JSON.stringify(outcome.messages), /TOOL_DENIED/);
    assert.equal(
      events.some((event) => event.type === "tool.call.started"),
      false,
    );
    assert.ok(
      events.some(
        (event) =>
          event.type === "tool.call.failed" &&
          event.data.error.code === "TOOL_DENIED",
      ),
    );
  });

  it("checks same-step tools in order and continues after denying one", async () => {
    let modelCall = 0;
    const modelPrompts: unknown[] = [];
    const precheckOrder: string[] = [];
    const executionOrder: string[] = [];
    const model = new MockLanguageModelV3({
      doStream: async (options) => {
        modelCall += 1;
        modelPrompts.push(options.prompt);
        if (modelCall === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "stream-start" as const, warnings: [] },
                {
                  type: "tool-call" as const,
                  toolCallId: "deny-double",
                  toolName: "double",
                  input: JSON.stringify({ value: 20 }),
                },
                {
                  type: "tool-call" as const,
                  toolCallId: "allow-increment",
                  toolName: "increment",
                  input: JSON.stringify({ value: 41 }),
                },
                {
                  type: "finish" as const,
                  finishReason: { unified: "tool-calls" as const, raw: undefined },
                  usage,
                },
              ],
            }),
          };
        }
        return textResponse("continued after the denial");
      },
    });
    const tools = new ToolRegistry([
      {
        metadata: {
          name: "double",
          version: "1",
          risk: "read",
          timeoutMs: 1_000,
          idempotent: true,
        },
        tool: tool({
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ value: z.number() }),
          execute: async ({ value }) => {
            executionOrder.push("double");
            return { value: value * 2 };
          },
        }),
      },
      {
        metadata: {
          name: "increment",
          version: "1",
          risk: "read",
          timeoutMs: 1_000,
          idempotent: true,
        },
        tool: tool({
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ value: z.number() }),
          execute: async ({ value }) => {
            executionOrder.push("increment");
            return { value: value + 1 };
          },
        }),
      },
    ]);
    const events: AgentEvent[] = [];
    const outcome = await new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools,
    }).execute({
      definition,
      messages: [userMessage()],
      signal: new AbortController().signal,
      generateId: () => `assistant-${modelCall}`,
      beforeToolExecute: ({ toolName }) => {
        precheckOrder.push(toolName);
        return toolName === "double"
          ? { allow: false, reason: "double is not permitted" }
          : { allow: true };
      },
      emit: createEmit(events),
    });

    assert.equal(outcome.text, "continued after the denial");
    assert.equal(modelCall, 2);
    assert.deepEqual(precheckOrder, ["double", "increment"]);
    assert.deepEqual(executionOrder, ["increment"]);
    assert.match(JSON.stringify(outcome.messages), /TOOL_DENIED/);
    assert.match(JSON.stringify(modelPrompts[1]), /TOOL_DENIED/);
    assert.equal(
      events.some(
        (event) =>
          event.type === "tool.call.started" &&
          event.data.toolName === "double",
      ),
      false,
    );
    assert.equal(
      events.filter(
        (event) =>
          event.type === "tool.call.completed" &&
          event.data.toolName === "increment",
      ).length,
      1,
    );
    assert.ok(
      events.some(
        (event) =>
          event.type === "tool.call.failed" &&
          event.data.toolCallId === "deny-double" &&
          event.data.error.code === "TOOL_DENIED",
      ),
    );
  });

  it("fails the run when the precheck throws or returns an invalid decision", async () => {
    const policyError = new Error("policy unavailable");
    const hooks: Array<() => unknown> = [
      () => {
        throw policyError;
      },
      () => ({ allow: false }),
      () => null,
      () => undefined,
      () => ({ allow: "yes" }),
      () => ({ allow: false, reason: "   " }),
    ];
    for (const beforeToolExecute of hooks) {
      let executeCount = 0;
      let receivedError: unknown;
      const model = new MockLanguageModelV3({
        doStream: async () => toolCallResponse("tool-calls"),
      });
      await assert.rejects(
        new AiSdkAgentLoop({
          models: new InMemoryModelRegistry({ test: model }),
          tools: doubleTool(async () => {
            executeCount += 1;
            return { value: 4 };
          }),
        }).execute({
          definition: { ...definition, tools: ["double"] },
          messages: [userMessage()],
          signal: new AbortController().signal,
          generateId: () => "assistant-1",
          beforeToolExecute: beforeToolExecute as BeforeToolExecute,
          emit: async () => undefined,
        }),
        (error: unknown) => {
          receivedError = error;
          return (
            error instanceof AgentError &&
            error.data.code === "TOOL_PRECHECK_FAILED"
          );
        },
      );
      assert.equal(executeCount, 0);
      if (beforeToolExecute === hooks[0]) {
        assert.equal((receivedError as AgentError).cause, policyError);
      }
    }
  });

  it("preserves a TOOL_PRECHECK_FAILED thrown by the precheck", async () => {
    const error = new AgentError({
      code: "TOOL_PRECHECK_FAILED",
      message: "policy is unavailable",
      retryable: false,
      phase: "tool",
    });
    const model = new MockLanguageModelV3({
      doStream: async () => toolCallResponse("tool-calls"),
    });

    await assert.rejects(
      new AiSdkAgentLoop({
        models: new InMemoryModelRegistry({ test: model }),
        tools: doubleTool(async () => ({ value: 4 })),
      }).execute({
        definition: { ...definition, tools: ["double"] },
        messages: [userMessage()],
        signal: new AbortController().signal,
        generateId: () => "assistant-1",
        beforeToolExecute: () => {
          throw error;
        },
        emit: async () => undefined,
      }),
      (received: unknown) => received === error,
    );
  });

  it("stops waiting for a precheck when the run is aborted", async () => {
    let executeCount = 0;
    let modelCalls = 0;
    let hookStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      hookStarted = resolve;
    });
    const controller = new AbortController();
    const events: AgentEvent[] = [];
    const execution = new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({
        test: new MockLanguageModelV3({
          doStream: async () => {
            modelCalls += 1;
            return toolCallResponse("tool-calls");
          },
        }),
      }),
      tools: doubleTool(async () => {
        executeCount += 1;
        return { value: 4 };
      }),
    }).execute({
      definition: { ...definition, tools: ["double"] },
      messages: [userMessage()],
      signal: controller.signal,
      generateId: () => "assistant-1",
      beforeToolExecute: async () => {
        hookStarted();
        return new Promise(() => undefined);
      },
      emit: createEmit(events),
    });

    await started;
    controller.abort("cancel precheck");
    await assert.rejects(execution);
    assert.equal(modelCalls, 1);
    assert.equal(executeCount, 0);
    assert.equal(
      events.some((event) => event.type === "tool.call.started"),
      false,
    );
  });

  it("does not apply the tool timeout while the precheck is waiting", async () => {
    let modelCall = 0;
    let executeCount = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCall += 1;
        if (modelCall === 1) return toolCallResponse("tool-calls");
        return textResponse("precheck finished");
      },
    });
    const tools = new ToolRegistry([
      {
        metadata: {
          name: "double",
          version: "1",
          risk: "read",
          timeoutMs: 5,
          idempotent: true,
        },
        tool: tool({
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ value: z.number() }),
          execute: async ({ value }) => {
            executeCount += 1;
            return { value: value * 2 };
          },
        }),
      },
    ]);
    const events: AgentEvent[] = [];
    const outcome = await new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools,
    }).execute({
      definition: { ...definition, tools: ["double"] },
      messages: [userMessage()],
      signal: new AbortController().signal,
      generateId: () => `message-${modelCall}`,
      beforeToolExecute: async () => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return { allow: true };
      },
      emit: createEmit(events),
    });

    assert.equal(outcome.text, "precheck finished");
    assert.equal(modelCall, 2);
    assert.equal(executeCount, 1);
    const toolPart = outcome.messages
      .flatMap((message) => message.parts)
      .find((part) => part.type === "dynamic-tool");
    assert.equal(toolPart?.type, "dynamic-tool");
    if (toolPart?.type === "dynamic-tool") {
      assert.equal(toolPart.state, "output-available");
      assert.deepEqual(toolPart.output, { value: 4 });
    }
    assert.equal(
      events.filter((event) => event.type === "tool.call.completed").length,
      1,
    );
    assert.equal(
      events.some(
        (event) =>
          event.type === "tool.call.failed" &&
          event.data.error.code === "TOOL_EXECUTION_FAILED",
      ),
      false,
    );
  });

  it("feeds a tool timeout back to the model with its timeout reason", async () => {
    let modelCall = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCall += 1;
        if (modelCall === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "stream-start" as const, warnings: [] },
                {
                  type: "tool-call" as const,
                  toolCallId: "timeout-call",
                  toolName: "slow",
                  input: JSON.stringify({ value: 2 }),
                },
                {
                  type: "finish" as const,
                  finishReason: { unified: "tool-calls" as const, raw: undefined },
                  usage,
                },
              ],
            }),
          };
        }
        return textResponse("The tool timed out.");
      },
    });
    const tools = new ToolRegistry([
      {
        metadata: {
          name: "slow",
          version: "1",
          risk: "read",
          timeoutMs: 10,
          idempotent: true,
        },
        tool: tool({
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ value: z.number() }),
          execute: async () => new Promise<{ value: number }>(() => undefined),
        }),
      },
    ]);
    const events: AgentEvent[] = [];
    const outcome = await new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools,
    }).execute({
      definition: { ...definition, tools: ["slow"] },
      messages: [userMessage()],
      signal: new AbortController().signal,
      generateId: () => `message-${modelCall}`,
      emit: createEmit(events),
    });

    assert.equal(outcome.text, "The tool timed out.");
    assert.match(JSON.stringify(outcome.messages), /timed out after 10ms/);
    assert.ok(
      events.some(
        (event) =>
          event.type === "tool.call.failed" &&
          event.data.error.message.includes("timed out after 10ms"),
      ),
    );
  });

  it("does not execute a tool after cancellation during tool setup", async () => {
    let executeCount = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start" as const, warnings: [] },
            {
              type: "tool-call" as const,
              toolCallId: "cancelled-call",
              toolName: "double",
              input: JSON.stringify({ value: 2 }),
            },
            {
              type: "finish" as const,
              finishReason: { unified: "tool-calls" as const, raw: undefined },
              usage,
            },
          ],
        }),
      }),
    });
    const tools = new ToolRegistry([
      {
        metadata: {
          name: "double",
          version: "1",
          risk: "read",
          timeoutMs: 1_000,
          idempotent: true,
        },
        tool: tool({
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ value: z.number() }),
          execute: async () => {
            executeCount += 1;
            return { value: 4 };
          },
        }),
      },
    ]);
    const controller = new AbortController();
    const execution = new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools,
    }).execute({
      definition: { ...definition, tools: ["double"] },
      messages: [userMessage()],
      signal: controller.signal,
      generateId: () => "unused",
      emit: async (type) => {
        if (type === "tool.call.started") controller.abort("before tool");
      },
    });

    await assert.rejects(execution);
    assert.equal(executeCount, 0);
  });

  it("does not let a model step timeout cut off an already running tool", async () => {
    let modelCall = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCall += 1;
        if (modelCall === 1) {
          return {
            stream: simulateReadableStream({
              chunks: [
                { type: "stream-start" as const, warnings: [] },
                {
                  type: "tool-call" as const,
                  toolCallId: "slow-but-valid",
                  toolName: "slow",
                  input: JSON.stringify({ value: 2 }),
                },
                {
                  type: "finish" as const,
                  finishReason: { unified: "tool-calls" as const, raw: undefined },
                  usage,
                },
              ],
            }),
          };
        }
        return textResponse("tool finished");
      },
    });
    const tools = new ToolRegistry([
      {
        metadata: {
          name: "slow",
          version: "1",
          risk: "read",
          timeoutMs: 300,
          idempotent: true,
        },
        tool: tool({
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ value: z.number() }),
          execute: async ({ value }) => {
            await new Promise((resolve) => setTimeout(resolve, 150));
            return { value: value * 2 };
          },
        }),
      },
    ]);
    const outcome = await new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools,
    }).execute({
      definition: {
        ...definition,
        tools: ["slow"],
        limits: { ...definition.limits, stepTimeoutMs: 100 },
      },
      messages: [userMessage()],
      signal: new AbortController().signal,
      generateId: () => `message-${modelCall}`,
      emit: async () => undefined,
    });

    assert.equal(outcome.text, "tool finished");
    assert.equal(modelCall, 2);
  });

  it("stops waiting for a tool when the run is aborted", async () => {
    let modelCalls = 0;
    let toolStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      toolStarted = resolve;
    });
    const model = new MockLanguageModelV3({
      doStream: async () => {
        modelCalls += 1;
        return {
          stream: simulateReadableStream({
            chunks: [
              { type: "stream-start" as const, warnings: [] },
              {
                type: "tool-call" as const,
                toolCallId: "slow-call",
                toolName: "double",
                input: JSON.stringify({ value: 2 }),
              },
              {
                type: "finish" as const,
                finishReason: { unified: "tool-calls" as const, raw: undefined },
                usage,
              },
            ],
          }),
        };
      },
    });
    const tools = new ToolRegistry([
      {
        metadata: {
          name: "double",
          version: "1",
          risk: "read",
          timeoutMs: 10_000,
          idempotent: true,
        },
        tool: tool({
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ value: z.number() }),
          execute: async () => {
            toolStarted();
            return new Promise<{ value: number }>(() => undefined);
          },
        }),
      },
    ]);
    const controller = new AbortController();
    const execution = new AiSdkAgentLoop({
      models: new InMemoryModelRegistry({ test: model }),
      tools,
    }).execute({
      definition: { ...definition, tools: ["double"] },
      messages: [userMessage()],
      signal: controller.signal,
      generateId: () => "unused",
      emit: async () => undefined,
    });

    await started;
    controller.abort("test cancellation");
    await assert.rejects(execution);
    assert.equal(modelCalls, 1);
  });

  it("fails instead of completing a partial transcript at maxSteps", async () => {
    const model = new MockLanguageModelV3({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start" as const, warnings: [] },
            {
              type: "tool-call" as const,
              toolCallId: "call-double",
              toolName: "double",
              input: JSON.stringify({ value: 2 }),
            },
            {
              type: "finish" as const,
              finishReason: { unified: "tool-calls" as const, raw: undefined },
              usage,
            },
          ],
        }),
      }),
    });
    const tools = new ToolRegistry([
      {
        metadata: {
          name: "double",
          version: "1",
          risk: "read",
          timeoutMs: 1_000,
          idempotent: true,
        },
        tool: tool({
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ value: z.number() }),
          execute: async ({ value }) => ({ value: value * 2 }),
        }),
      },
    ]);

    await assert.rejects(
      new AiSdkAgentLoop({
        models: new InMemoryModelRegistry({ test: model }),
        tools,
      }).execute({
        definition: { ...definition, tools: ["double"], limits: { ...definition.limits, maxSteps: 1 } },
        messages: [userMessage()],
        signal: new AbortController().signal,
        generateId: () => "assistant-1",
        emit: async () => undefined,
      }),
      (error: unknown) =>
        error instanceof Error &&
        "data" in error &&
        (error as { data?: { code?: string } }).data?.code ===
          "RUN_LIMIT_EXCEEDED",
    );
  });
});

describe("beforeToolExecute Runtime integration", () => {
  it("saves the original request and unknown receipt while the Run remains failed", async () => {
    const threadId = "thread-unknown-outcome";
    const committed: UIMessage[] = [
      { ...userMessage("remember this"), id: "old-user" },
      {
        id: "old-assistant",
        role: "assistant",
        parts: [{ type: "text", text: "I remember it." }],
      },
    ];
    const store = new CountingStore();
    await store.save(threadId, committed);
    store.saveCount = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => toolCallResponse("tool-calls"),
    });
    const tools = new ToolRegistry([
      {
        metadata: {
          name: "double",
          version: "1",
          risk: "external_side_effect",
          timeoutMs: 1_000,
          idempotent: false,
        },
        tool: tool({
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ ok: z.boolean() }),
          execute: async () => {
            throw new Error("connection lost after dispatch");
          },
        }),
      },
    ]);
    const runtime = new DefaultAgentRuntime({
      catalog: new InMemoryAgentCatalog([
        {
          ...definition,
          tools: ["double"],
          limits: { ...definition.limits, maxSteps: 2 },
        },
      ]),
      loop: new AiSdkAgentLoop({
        models: new InMemoryModelRegistry({ test: model }),
        tools,
      }),
      store,
    });

    const handle = await runtime.run({
      agentId: "test",
      threadId,
      messages: [userMessage("run the tool")],
    });
    const result = await handle.result;

    assert.equal(result.status, "failed");
    assert.equal(result.error?.code, "TOOL_OUTCOME_UNKNOWN");
    assert.equal(store.saveCount, 1);
    const saved = await store.getMessages(threadId);
    assert.deepEqual(saved.slice(0, committed.length), committed);
    const savedRequest = saved.at(-2)?.parts[0];
    assert.equal(savedRequest?.type === "text" && savedRequest.text, "run the tool");
    assert.match(JSON.stringify(saved.at(-1)), /TOOL_OUTCOME_UNKNOWN/);
  });

  for (const interruption of ["cancel", "total-timeout"] as const) {
    it(`persists TOOL_OUTCOME_UNKNOWN and fails the Run without replay when a dispatched non-idempotent tool hits ${interruption}`, async () => {
      const directory = await mkdtemp(join(tmpdir(), `serika-unknown-${interruption}-`));
      try {
        const threadId = `thread-dispatched-non-idempotent-${interruption}`;
        const committed: UIMessage[] = [
          { ...userMessage("earlier context"), id: "old-user" },
          { id: "old-assistant", role: "assistant", parts: [{ type: "text", text: "Acknowledged." }] },
        ];
        const store = new JsonlAgentStore({ directory });
        await store.save(threadId, committed);

        const entered = deferred<void>();
        const releaseTool = deferred<{ ok: boolean }>();
        const executedIds: string[] = [];
        let modelCalls = 0;
        const prompts: unknown[] = [];
        const model = new MockLanguageModelV3({
          doStream: async (request) => {
            modelCalls += 1;
            prompts.push(request.prompt);
            return modelCalls === 1
              ? multipleToolCallResponse("tool-calls")
              : textResponse("Observed unknown receipt without replaying.");
          },
        });
        const tools = new ToolRegistry([
          {
            metadata: {
              name: "double",
              version: "1",
              risk: "external_side_effect",
              timeoutMs: 5_000,
              idempotent: false,
            },
            tool: tool({
              inputSchema: z.object({ value: z.number() }),
              outputSchema: z.object({ ok: z.boolean() }),
              execute: async (_input, context) => {
                executedIds.push(context.toolCallId);
                entered.resolve();
                // Intentionally ignore context.abortSignal to exercise an uncooperative external side effect.
                return releaseTool.promise;
              },
            }),
          },
        ]);
        const runtime = new DefaultAgentRuntime({
          catalog: new InMemoryAgentCatalog([
            {
              ...definition,
              tools: ["double"],
              limits: {
                maxSteps: 3,
                totalTimeoutMs: interruption === "total-timeout" ? 40 : 5_000,
                stepTimeoutMs: 2_000,
              },
            },
          ]),
          loop: new AiSdkAgentLoop({
            models: new InMemoryModelRegistry({ test: model }),
            tools,
            modelRetryDelaysMs: [1],
          }),
          store,
        });

        const handle = await runtime.run({
          agentId: "test",
          threadId,
          messages: [userMessage("mutate external system")],
        });
        const streamedEventsPromise = (async () => {
          const collected: AgentEvent[] = [];
          for await (const event of handle.events) collected.push(event);
          return collected;
        })();

        await within400ms(entered.promise);
        if (interruption === "cancel") {
          await Promise.all([handle.cancel("user stop"), handle.cancel("duplicate user stop")]);
        }

        const result = await within400ms(handle.result);
        // Competing late cancel after settlement and late tool resolution must not alter terminal facts.
        await handle.cancel("late stop after settlement");
        releaseTool.resolve({ ok: true });
        await new Promise((resolve) => setImmediate(resolve));
        const streamedEvents = await streamedEventsPromise;

        assert.equal(result.status, "failed");
        assert.equal(result.error?.code, "TOOL_OUTCOME_UNKNOWN");
        assert.equal(result.error?.retryable, false);
        assert.equal(modelCalls, 1);
        assert.deepEqual(executedIds, ["first-call"]);

        const runRecord = await store.getRun(handle.runId);
        assert.equal(runRecord?.status, "failed");
        assert.equal(runRecord?.result?.error?.code, "TOOL_OUTCOME_UNKNOWN");

        const storedEvents = await store.list(handle.runId);
        assert.deepEqual(streamedEvents, storedEvents);
        assert.ok(storedEvents.every((event, index) => event.sequence === index + 1));
        const failedToolEvents = storedEvents.filter((event) => event.type === "tool.call.failed");
        assert.equal(failedToolEvents.length, 1);
        assert.equal(failedToolEvents[0]?.data.toolCallId, "first-call");
        assert.equal(failedToolEvents[0]?.data.error.code, "TOOL_OUTCOME_UNKNOWN");
        const runFailedEvents = storedEvents.filter((event) => event.type === "run.failed");
        assert.equal(runFailedEvents.length, 1);
        assert.equal(runFailedEvents[0]?.data.error.code, "TOOL_OUTCOME_UNKNOWN");
        assert.equal(
          storedEvents.some((event) =>
            event.type === "run.cancelled" || event.type === "run.timed_out" || event.type === "run.completed" || event.type === "tool.call.completed"),
          false,
        );

        const reopened = new JsonlAgentStore({ directory });
        const saved = await reopened.getMessages(threadId);
        assert.equal(saved.length, committed.length + 2);
        assert.deepEqual(saved.slice(0, committed.length), committed);
        assert.deepEqual(saved[committed.length]?.parts, [{ type: "text", text: "mutate external system" }]);
        const assistantMessage = saved.at(-1);
        assert.equal(assistantMessage?.role, "assistant");
        assert.equal(assistantMessage?.parts.length, 1);
        const toolPart = assistantMessage?.parts[0];
        assert.equal(toolPart?.type, "dynamic-tool");
        if (toolPart?.type === "dynamic-tool") {
          assert.equal(toolPart.toolCallId, "first-call");
          assert.equal(toolPart.state, "output-error");
          assert.match(toolPart.errorText, /^TOOL_OUTCOME_UNKNOWN:/);
        }

        // Next Run on the reopened transcript sees the persisted unknown receipt and never replays the tool.
        const followUpRuntime = new DefaultAgentRuntime({
          catalog: new InMemoryAgentCatalog([{ ...definition, tools: ["double"] }]),
          loop: new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ test: model }), tools }),
          store: reopened,
        });
        const followUp = await followUpRuntime.run({
          agentId: "test",
          threadId,
          messages: [{ id: "user-2", role: "user", parts: [{ type: "text", text: "status check" }] }],
        });
        const followUpResult = await within400ms(followUp.result);
        assert.equal(followUpResult.status, "completed");
        assert.deepEqual(executedIds, ["first-call"]);
        assert.match(JSON.stringify(prompts[1]), /TOOL_OUTCOME_UNKNOWN/);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  }

  for (const interruption of ["cancel", "total-timeout"] as const) {
    it(`preserves ${interruption === "cancel" ? "cancelled" : "timed_out"} without saving when a dispatched idempotent tool hits ${interruption}`, async () => {
      const directory = await mkdtemp(join(tmpdir(), `serika-idempotent-${interruption}-`));
      try {
        const threadId = `thread-dispatched-idempotent-${interruption}`;
        const committed: UIMessage[] = [{ ...userMessage("existing"), id: "old-user" }];
        const store = new JsonlAgentStore({ directory });
        await store.save(threadId, committed);

        const entered = deferred<void>();
        const releaseTool = deferred<{ value: number }>();
        let executions = 0;
        const model = new MockLanguageModelV3({ doStream: async () => toolCallResponse("tool-calls") });
        const runtime = new DefaultAgentRuntime({
          catalog: new InMemoryAgentCatalog([
            {
              ...definition,
              tools: ["double"],
              limits: {
                maxSteps: 2,
                totalTimeoutMs: interruption === "total-timeout" ? 40 : 5_000,
                stepTimeoutMs: 2_000,
              },
            },
          ]),
          loop: new AiSdkAgentLoop({
            models: new InMemoryModelRegistry({ test: model }),
            tools: doubleTool(() => {
              executions += 1;
              entered.resolve();
              return releaseTool.promise;
            }),
          }),
          store,
        });

        const handle = await runtime.run({
          agentId: "test",
          threadId,
          messages: [userMessage("read double")],
        });
        await within400ms(entered.promise);
        if (interruption === "cancel") await handle.cancel("cancel idempotent tool");
        const result = await within400ms(handle.result);
        releaseTool.resolve({ value: 4 });

        assert.equal(executions, 1);
        assert.equal(result.status, interruption === "cancel" ? "cancelled" : "timed_out");
        assert.equal(result.error?.code, interruption === "cancel" ? "RUN_CANCELLED" : "RUN_TIMEOUT");
        const events = await store.list(handle.runId);
        assert.equal(events.some((event) => event.type === "tool.call.failed"), false);
        assert.deepEqual(await new JsonlAgentStore({ directory }).getMessages(threadId), committed);
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    });
  }

  it("cancels without TOOL_OUTCOME_UNKNOWN or saving if aborted at the start barrier before registered.execute enters", async () => {
    const enteredBarrier = deferred<void>();
    const releaseBarrier = deferred<void>();
    class StartBarrierStore extends CountingStore {
      override async append(event: AgentEvent): Promise<void> {
        await super.append(event);
        if (event.type === "tool.call.started") {
          enteredBarrier.resolve();
          await releaseBarrier.promise;
        }
      }
    }
    const store = new StartBarrierStore();
    let executions = 0;
    const model = new MockLanguageModelV3({ doStream: async () => toolCallResponse("tool-calls") });
    const tools = new ToolRegistry([
      {
        metadata: { name: "double", version: "1", risk: "write", timeoutMs: 2_000, idempotent: false },
        tool: tool({
          inputSchema: z.object({ value: z.number() }),
          outputSchema: z.object({ ok: z.boolean() }),
          execute: async () => {
            executions += 1;
            return { ok: true };
          },
        }),
      },
    ]);
    const runtime = new DefaultAgentRuntime({
      catalog: new InMemoryAgentCatalog([{ ...definition, tools: ["double"] }]),
      loop: new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ test: model }), tools }),
      store,
    });
    const handle = await runtime.run({
      agentId: "test",
      threadId: "thread-cancel-before-dispatch",
      messages: [userMessage("do not dispatch")],
    });
    await within400ms(enteredBarrier.promise);
    await handle.cancel("cancelled before execute");
    releaseBarrier.resolve();
    const result = await within400ms(handle.result);

    assert.equal(executions, 0);
    assert.equal(result.status, "cancelled");
    assert.equal(result.error?.code, "RUN_CANCELLED");
    assert.equal(store.saveCount, 0);
    const events = await store.list(handle.runId);
    assert.equal(events.some((event) => event.type === "tool.call.failed"), false);
  });

  it("does not save when beforeToolExecute fails in the real runtime loop", async () => {
    const threadId = "thread-precheck-failure";
    const { committed, executeCount, modelCalls, runtime, store } =
      await createPrecheckRuntime({
        threadId,
        beforeToolExecute: () => {
          throw new Error("policy unavailable");
        },
      });

    const handle = await runtime.run({
      agentId: "test",
      threadId,
      messages: [userMessage("run the tool")],
    });
    const eventsPromise = (async () => {
      const events: AgentEvent[] = [];
      for await (const event of handle.events) events.push(event);
      return events;
    })();
    const result = await handle.result;
    const events = await eventsPromise;

    assert.equal(result.status, "failed");
    assert.equal(result.error?.code, "TOOL_PRECHECK_FAILED");
    assert.equal(modelCalls.value, 1);
    assert.equal(executeCount.value, 0);
    assert.equal(store.saveCount, 0);
    assert.deepEqual(await store.getMessages(threadId), committed);
    assert.equal(events.some((event) => event.type === "run.completed"), false);
  });

  it("does not save when cancelling a pending beforeToolExecute in the real runtime loop", async () => {
    const threadId = "thread-precheck-cancel";
    const { committed, executeCount, modelCalls, runtime, started, store } =
      await createPrecheckRuntime({
        threadId,
        beforeToolExecute: ({ signal }) => waitForAbort(signal),
      });

    const handle = await runtime.run({
      agentId: "test",
      threadId,
      messages: [userMessage("run the tool")],
    });
    const eventsPromise = (async () => {
      const events: AgentEvent[] = [];
      for await (const event of handle.events) events.push(event);
      return events;
    })();
    await started;
    await handle.cancel("cancel precheck");
    const result = await handle.result;
    const events = await eventsPromise;

    assert.equal(result.status, "cancelled");
    assert.equal(result.error?.code, "RUN_CANCELLED");
    assert.equal(modelCalls.value, 1);
    assert.equal(executeCount.value, 0);
    assert.equal(store.saveCount, 0);
    assert.deepEqual(await store.getMessages(threadId), committed);
    assert.equal(events.some((event) => event.type === "run.completed"), false);
  });

  it("does not spend the run timeout while beforeToolExecute awaits approval", async () => {
    const threadId = "thread-precheck-timeout";
    const { committed, executeCount, modelCalls, runtime, started, store } =
      await createPrecheckRuntime({
        threadId,
        totalTimeoutMs: 200,
        beforeToolExecute: ({ signal }) => waitForAbort(signal),
      });

    const handle = await runtime.run({
      agentId: "test",
      threadId,
      messages: [userMessage("run the tool")],
    });
    const eventsPromise = (async () => {
      const events: AgentEvent[] = [];
      for await (const event of handle.events) events.push(event);
      return events;
    })();
    await started;
    await new Promise((resolve) => setTimeout(resolve, 250));
    await handle.cancel("cancel after approval wait");
    const result = await handle.result;
    const events = await eventsPromise;

    assert.equal(result.status, "cancelled");
    assert.equal(result.error?.code, "RUN_CANCELLED");
    assert.equal(modelCalls.value, 1);
    assert.equal(executeCount.value, 0);
    assert.equal(store.saveCount, 0);
    assert.deepEqual(await store.getMessages(threadId), committed);
    assert.equal(events.some((event) => event.type === "run.completed"), false);
  });
});

it("provider overflow recalibrates once and never replays a tool already completed in the Run", async () => {
  let calls = 0, tools = 0, recovered = 0, ids = 0;
  const overflow = new APICallError({ message: "context length exceeded: input 42000 tokens", statusCode: 400,
    url: "https://fixture.invalid", requestBodyValues: {}, isRetryable: false,
    responseBody: JSON.stringify({ error: { code: "context_length_exceeded", input_tokens: 42000 } }) });
  const model = new MockLanguageModelV3({ doStream: async request => {
    calls++;
    if (calls === 1) return toolCallResponse("tool-calls");
    if (calls === 2) throw overflow;
    assert.match(JSON.stringify(request.prompt), /bounded/);
    return textResponse("done");
  } });
  const loop = new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ test: model }), tools: doubleTool(() => { tools++; return { value: 4 }; }) });
  const result = await loop.execute({ definition: { ...definition, tools: ["double"] }, messages: [userMessage()], signal: new AbortController().signal,
    generateId: () => `overflow-${++ids}`, emit: createEmit([]), prepareModelContext: ({ messages, contextOverflow }) => {
      if (!contextOverflow) return messages;
      recovered++; assert.equal(contextOverflow.inputTokens, 42000);
      return [...messages, { id: "bounded", role: "assistant", parts: [{ type: "text", text: "bounded" }] }];
    } });
  assert.equal(result.text, "done"); assert.equal(calls, 3); assert.equal(tools, 1); assert.equal(recovered, 1);
});

it("a second overflow or an overflow after visible output fails without another dispatch", async () => {
  for (const started of [false, true]) {
    let calls = 0, recovered = 0;
    const error = new APICallError({ message: "input too long: input 42000 tokens", statusCode: 400, isRetryable: false,
      url: "https://fixture.invalid", requestBodyValues: {}, responseBody: JSON.stringify({ error: { code: "context_length_exceeded", input_tokens: 42000 } }) });
    const model = new MockLanguageModelV3({ doStream: async () => {
      calls++;
      if (!started) throw error;
      return { stream: simulateReadableStream({ chunks: [
        { type: "stream-start" as const, warnings: [] }, { type: "text-start" as const, id: "t" },
        { type: "text-delta" as const, id: "t", delta: "started" }, { type: "error" as const, error },
      ] }) };
    } });
    const loop = new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ test: model }), tools: doubleTool(() => { throw new Error("must not execute"); }) });
    await assert.rejects(loop.execute({ definition: { ...definition, tools: ["double"] }, messages: [userMessage()], signal: new AbortController().signal,
      generateId: () => "overflow", emit: createEmit([]), prepareModelContext: ({ messages, contextOverflow }) => { if (contextOverflow) recovered++; return messages; } }), /Model stream returned an error/);
    assert.equal(calls, started ? 1 : 2); assert.equal(recovered, started ? 0 : 1);
  }
});

it("replays reasoning across same-turn tool steps, omits prior-turn reasoning from prompts, and keeps visible text clean", async () => {
  const prompts: unknown[] = [];
  let calls = 0, ids = 0;
  const model = new MockLanguageModelV3({ doStream: async request => {
    calls++;
    prompts.push(request.prompt);
    if (calls === 1) {
      return { stream: simulateReadableStream({ chunks: [
        { type: "stream-start" as const, warnings: [] },
        { type: "reasoning-start" as const, id: "r1" },
        { type: "reasoning-delta" as const, id: "r1", delta: "step-1 internal thought" },
        { type: "reasoning-end" as const, id: "r1" },
        { type: "tool-call" as const, toolCallId: "call-1", toolName: "double", input: JSON.stringify({ value: 3 }),
          providerMetadata: { google: { thoughtSignature: "sig-1" } } },
        { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: undefined }, usage },
      ] }) };
    }
    return { stream: simulateReadableStream({ chunks: [
      { type: "stream-start" as const, warnings: [] },
      { type: "reasoning-start" as const, id: "r2" },
      { type: "reasoning-delta" as const, id: "r2", delta: "step-2 final thought" },
      { type: "reasoning-end" as const, id: "r2" },
      { type: "text-start" as const, id: "t2" },
      { type: "text-delta" as const, id: "t2", delta: "6" },
      { type: "text-end" as const, id: "t2" },
      { type: "finish" as const, finishReason: { unified: "stop" as const, raw: undefined }, usage },
    ] }) };
  } });
  const events: AgentEvent[] = [];
  const priorMessages = [
    { id: "u0", role: "user" as const, parts: [{ type: "text" as const, text: "earlier" }] },
    { id: "a0", role: "assistant" as const, parts: [{ type: "reasoning" as const, text: "old-turn secret thought" }, { type: "text" as const, text: "earlier reply" }] },
    userMessage("double 3"),
  ];
  const loop = new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ test: model }), tools: doubleTool(() => ({ value: 6 })) });
  const outcome = await loop.execute({ definition: { ...definition, tools: ["double"] }, messages: priorMessages,
    signal: new AbortController().signal, generateId: () => `reason-${++ids}`, emit: createEmit(events) });
  assert.equal(outcome.stopReason, "completed");
  assert.equal(outcome.text, "6");
  assert.deepEqual(events.filter(event => event.type === "message.delta").map(event => event.data.text), ["6"]);
  assert.equal(JSON.stringify(prompts[0]).includes("old-turn secret thought"), false);
  assert.equal(JSON.stringify(prompts[1]).includes("old-turn secret thought"), false);
  assert.equal(JSON.stringify(prompts[1]).includes("step-1 internal thought"), true);
  assert.equal(JSON.stringify(prompts[1]).includes("sig-1"), true);
  assert.equal(outcome.messages[1]!.parts.some(part => part.type === "reasoning" && part.text === "old-turn secret thought"), true);
  assert.equal(outcome.messages[3]!.parts[0]?.type, "reasoning");
  assert.equal(outcome.messages[4]!.parts[0]?.type, "reasoning");
});

it("executes contiguous auto-approved read+idempotent calls concurrently up to limit 4, falls back to serial on approval/write, and preserves order and steer bounds", async () => {
  let active = 0, peak = 0, step = 0, ids = 0, prompted = 0;
  const order: string[] = [];
  const gates = Array.from({ length: 5 }, () => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; });
  let startedFour!: () => void;
  const fourRunning = new Promise<void>(r => { startedFour = r; });
  const tools = new ToolRegistry([
    { metadata: { name: "fast_read", version: "1", risk: "read", timeoutMs: 2_000, idempotent: true },
      tool: tool({ inputSchema: z.object({ index: z.number(), ask: z.boolean().optional() }), execute: async ({ index }) => {
        active += 1; peak = Math.max(peak, active); order.push(`read:${index}:start`);
        if (active === 4) startedFour();
        await gates[index]?.promise;
        order.push(`read:${index}:end`); active -= 1;
        return { index };
      } }) },
    { metadata: { name: "write_item", version: "1", risk: "write", timeoutMs: 2_000, idempotent: false },
      tool: tool({ inputSchema: z.object({ value: z.string() }), execute: async ({ value }) => {
        assert.equal(active, 0); order.push(`write:${value}`); return { written: value };
      } }) },
  ]);
  const model = new MockLanguageModelV3({ doStream: async () => {
    if (++step > 1) return textResponse("all done");
    return { stream: simulateReadableStream({ chunks: [
      { type: "stream-start" as const, warnings: [] },
      ...Array.from({ length: 5 }, (_, i) => ({ type: "tool-call" as const, toolCallId: `r-${i}`, toolName: "fast_read", input: JSON.stringify({ index: i }) })),
      { type: "tool-call" as const, toolCallId: "r-ask", toolName: "fast_read", input: JSON.stringify({ index: 0, ask: true }) },
      { type: "tool-call" as const, toolCallId: "w-1", toolName: "write_item", input: JSON.stringify({ value: "v1" }) },
      { type: "tool-call" as const, toolCallId: "r-after", toolName: "fast_read", input: JSON.stringify({ index: 0 }) },
      { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: undefined }, usage },
    ] }) };
  } });
  const events: AgentEvent[] = [];
  const runPromise = new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ test: model }), tools }).execute({
    definition: { ...definition, tools: ["fast_read", "write_item"] }, messages: [userMessage()],
    signal: new AbortController().signal, generateId: () => `batch-${++ids}`, emit: createEmit(events),
    beforeToolExecute: async call => {
      const parsed = call.input as { ask?: boolean };
      if (parsed.ask) {
        if (call.onlyAutoApprove) return { allow: false, reason: "approval_required", approvalRequired: true };
        assert.equal(active, 0, "interactive approval must not open while batch tools are running");
        prompted += 1;
        return { allow: true };
      }
      return { allow: true };
    },
  });
  await fourRunning;
  assert.equal(peak, 4);
  assert.deepEqual(order, ["read:0:start", "read:1:start", "read:2:start", "read:3:start"]);
  gates[2]!.resolve(); gates[1]!.resolve();
  await new Promise(r => setTimeout(r, 15));
  gates[4]!.resolve(); gates[0]!.resolve(); gates[3]!.resolve();
  const outcome = await runPromise;
  assert.equal(outcome.stopReason, "completed");
  assert.equal(peak, 4);
  assert.equal(prompted, 1);
  const completedIds = events.filter(e => e.type === "tool.call.completed").map(e => e.data.toolCallId);
  assert.deepEqual(completedIds, ["r-0", "r-1", "r-2", "r-3", "r-4", "r-ask", "w-1", "r-after"]);
  assert.ok(order.indexOf("write:v1") > order.indexOf("read:4:end"));
  assert.equal(order.at(-1), "read:0:end");

  const startedAfterStop: string[] = [];
  const stopModel = new MockLanguageModelV3({ doStream: async () => ({ stream: simulateReadableStream({ chunks: [
    { type: "stream-start" as const, warnings: [] },
    ...Array.from({ length: 4 }, (_, i) => ({ type: "tool-call" as const, toolCallId: `s-${i}`, toolName: "fast_read", input: JSON.stringify({ index: 0 }) })),
    { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: undefined }, usage },
  ] }) }) });
  await assert.rejects(
    new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ test: stopModel }), tools, maxConcurrentReadTools: 2 }).execute({
      definition: { ...definition, tools: ["fast_read"] }, messages: [userMessage()],
      signal: new AbortController().signal, generateId: () => `stop-${++ids}`,
      emit: async (type, data) => { if (type === "tool.call.started") startedAfterStop.push((data as { toolCallId: string }).toolCallId); },
      beforeToolExecute: async () => ({ allow: true }),
      afterToolCall: async ({ toolCallId }) => toolCallId === "s-1" ? { kind: "stop", message: "halt after wave 1" } : undefined,
    }),
    /halt after wave 1/,
  );
  assert.deepEqual(startedAfterStop, ["s-0", "s-1"]);
});

it("emits unique 1-to-1 paired toolCallIds to providers for split, incomplete, and repeated tool calls without mutating input messages", async () => {
  const seenPrompts: unknown[][] = [];
  const assertProviderToolInvariants = (prompt: readonly { role: string; content: unknown }[]) => {
    const seenToolCallIds = new Set<string>();
    for (let i = 0; i < prompt.length; i += 1) {
      const msg = prompt[i]!;
      if (msg.role === "assistant" && Array.isArray(msg.content)) {
        const calls = msg.content.filter((p): p is { type: "tool-call"; toolCallId: string } => p.type === "tool-call");
        if (calls.length > 0) {
          const callIds = calls.map(c => c.toolCallId);
          for (const id of callIds) {
            assert.equal(seenToolCallIds.has(id), false, `duplicate toolCallId sent to provider: ${id}`);
            assert.ok(id.length <= 40, `projected toolCallId exceeds 40 chars: ${id}`);
            seenToolCallIds.add(id);
          }
          const next = prompt[i + 1];
          assert.equal(next?.role, "tool", `assistant tool-call (${callIds.join(",")}) must be followed immediately by a tool message`);
          assert.ok(Array.isArray(next.content));
          const resultIds = (next.content as Array<{ type: string; toolCallId: string }>)
            .filter(p => p.type === "tool-result")
            .map(p => p.toolCallId);
          assert.deepEqual(resultIds, callIds, "tool-result IDs must match preceding assistant tool-call IDs 1-to-1");
        }
      } else if (msg.role === "tool") {
        const prev = prompt[i - 1];
        assert.equal(prev?.role, "assistant", "tool message must immediately follow an assistant tool-call message");
      }
    }
    return seenToolCallIds;
  };

  const longId = "call_00_ET_L6zPqw7oUDKg7bJoeWZu062899";
  const inputMessages: UIMessage[] = [
    { id: "u1", role: "user", parts: [{ type: "text", text: "first" }] },
    // Split call + result (compaction/emergency-floor boundary shape from CE03/CE05)
    { id: "split-call", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "write_file", toolCallId: "fidelity-write", state: "input-available", input: { path: "notes/uncertain.txt" } }] },
    { id: "split-result", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "write_file", toolCallId: "fidelity-write", state: "output-error", input: { path: "notes/uncertain.txt" }, errorText: "TOOL_OUTCOME_UNKNOWN" }] },
    // Unpaired incomplete tool call with sibling text
    { id: "orphan-call", role: "assistant", parts: [{ type: "text", text: "checking..." }, { type: "dynamic-tool", toolName: "read_file", toolCallId: "dangling-1", state: "input-available", input: { path: "a.md" } }] },
    // Two completed calls in separate turns reusing the same long provider toolCallId
    { id: "u2", role: "user", parts: [{ type: "text", text: "second" }] },
    { id: "dup-1", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "read_file", toolCallId: longId, state: "output-available", input: { path: "a.md" }, output: { ok: true, content: "A" } }] },
    { id: "u3", role: "user", parts: [{ type: "text", text: "third" }] },
    { id: "dup-2", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "read_file", toolCallId: longId, state: "output-available", input: { path: "b.md" }, output: { ok: true, content: "B" } }] },
  ];
  const snapshot = structuredClone(inputMessages);
  const model = new MockLanguageModelV3({
    doStream: async ({ prompt }) => {
      seenPrompts.push(prompt);
      assertProviderToolInvariants(prompt);
      return textResponse("ok");
    },
  });
  const outcome = await new AiSdkAgentLoop({
    models: new InMemoryModelRegistry({ test: model }),
    tools: new ToolRegistry([]),
  }).execute({
    definition: { ...definition, tools: [] },
    messages: inputMessages,
    signal: new AbortController().signal,
    generateId: () => "reply-1",
    emit: createEmit([]),
  });
  assert.equal(outcome.stopReason, "completed");
  assert.equal(seenPrompts.length, 1);
  const emittedIds = assertProviderToolInvariants(seenPrompts[0] as { role: string; content: unknown }[]);
  assert.equal(emittedIds.size, 3);
  assert.equal(emittedIds.has("fidelity-write"), true);
  assert.equal(emittedIds.has(longId), true);
  assert.equal(emittedIds.has("dangling-1"), false);
  // Original transcript messages remain completely untouched.
  assert.deepEqual(inputMessages, snapshot);
});
