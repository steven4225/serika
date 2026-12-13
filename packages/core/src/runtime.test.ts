import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { simulateReadableStream, type UIMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import {
  AgentError,
  DefaultAgentRuntime,
  InMemoryAgentCatalog,
  InMemoryAgentStore,
  type AgentDefinition,
  type AgentEvent,
  type AgentLoop,
  type AgentRuntimeOptions,
  type BeforeToolExecute,
  type RunRecord,
  type RunResult,
  type RunStatus,
} from "./index.js";
import { SteeringMailbox } from "./steering.js";

const definition: AgentDefinition = {
  id: "test", version: "1", instructions: "test", model: "mock", tools: [],
  limits: { maxSteps: 2, totalTimeoutMs: 1_000, stepTimeoutMs: 500 },
};

const userMessage = (id: string, text: string): UIMessage => ({ id, role: "user", parts: [{ type: "text", text }] });
const completedOutcome = (messages: UIMessage[], text = "ok") => ({ text, messages, steps: 1, usage: {}, stopReason: "completed" as const });

function deferred() {
  let resolve!: () => void;
  return { promise: new Promise<void>((r) => { resolve = r; }), resolve };
}

function waitForAbort(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) return reject(signal.reason);
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

const hasAgentCode = (code: string) => (error: unknown) =>
  typeof error === "object" && error !== null && "data" in error && (error as { data?: { code?: string } }).data?.code === code;

class CountingStore extends InMemoryAgentStore {
  createCount = 0;
  saveCount = 0;
  onCreate?: () => Promise<void>;
  onSave?: () => Promise<void>;
  failCompletedAppend = false;
  failCompletedTransition = false;

  override async create(record: RunRecord): Promise<void> {
    this.createCount += 1;
    await this.onCreate?.();
    await super.create(record);
  }
  override async save(threadId: string, messages: UIMessage[]): Promise<void> {
    this.saveCount += 1;
    await this.onSave?.();
    await super.save(threadId, messages);
  }
  override async append(event: AgentEvent): Promise<void> {
    if (this.failCompletedAppend && event.type === "run.completed") throw new Error("notification unavailable");
    await super.append(event);
  }
  override async transition(runId: string, expectedVersion: number, status: RunStatus, result?: RunResult): Promise<RunRecord> {
    if (this.failCompletedTransition && status === "completed") throw new Error("terminal transition unavailable");
    return super.transition(runId, expectedVersion, status, result);
  }
}

function makeRuntime(opts: Partial<AgentRuntimeOptions> & { loop: AgentLoop; def?: AgentDefinition; store?: CountingStore }) {
  const store = opts.store ?? new CountingStore();
  const runtime = new DefaultAgentRuntime({ catalog: new InMemoryAgentCatalog([opts.def ?? definition]), ...opts, store });
  return { runtime, store };
}

describe("DefaultAgentRuntime", () => {
  it("wraps beforeToolExecute, pauses timeout during beforeToolExecute/afterToolCall, and resumes or cancels cleanly", async () => {
    const shortDef = { ...definition, limits: { ...definition.limits, totalTimeoutMs: 50 } };
    const beforeToolExecute: BeforeToolExecute = ({ toolName }) => (assert.equal(toolName, "lookup"), { allow: true });
    let received: BeforeToolExecute | undefined;
    const { runtime: r1 } = makeRuntime({
      beforeToolExecute,
      loop: {
        async execute(input) {
          received = input.beforeToolExecute;
          const decision = await input.beforeToolExecute?.({ toolName: "lookup", toolCallId: "c1", input: {}, definition: input.definition, signal: input.signal });
          assert.deepEqual(decision, { allow: true });
          return completedOutcome(input.messages);
        },
      },
    });
    assert.equal((await (await r1.run({ agentId: "test", threadId: "t1", messages: [userMessage("u1", "hi")] })).result).status, "completed");
    assert.equal(typeof received, "function");
    assert.notEqual(received, beforeToolExecute);

    for (const [hookKind, hangAfter] of [["before", false], ["after", false], ["before", true]] as const) {
      const entered = deferred(), gate = deferred();
      const { runtime } = makeRuntime({
        def: shortDef,
        ...(hookKind === "before"
          ? { beforeToolExecute: async () => { entered.resolve(); await gate.promise; return { allow: true }; } }
          : { afterToolCall: async () => { entered.resolve(); await gate.promise; return undefined; } }),
        loop: {
          async execute(input) {
            if (hookKind === "before") {
              await input.beforeToolExecute?.({ toolName: "lookup", toolCallId: "c1", input: {}, definition: input.definition, signal: input.signal });
            } else {
              await input.afterToolCall?.({ toolName: "discover", toolCallId: "c1", input: {}, output: {}, runMessages: [], definition: input.definition, signal: input.signal });
            }
            return hangAfter ? waitForAbort(input.signal) : completedOutcome(input.messages);
          },
        },
      });
      const handle = await runtime.run({ agentId: "test", threadId: `t-${hookKind}-${hangAfter}`, messages: [userMessage("u1", "hi")] });
      await entered.promise;
      await new Promise((r) => setTimeout(r, 75));
      gate.resolve();
      assert.equal((await handle.result).status, hangAfter ? "timed_out" : "completed");
    }

    const cancelEntered = deferred();
    const { runtime: rCancel } = makeRuntime({
      def: shortDef,
      beforeToolExecute: ({ signal }) => { cancelEntered.resolve(); return waitForAbort(signal); },
      loop: {
        async execute(input) {
          await input.beforeToolExecute?.({ toolName: "lookup", toolCallId: "c1", input: {}, definition: input.definition, signal: input.signal });
          throw new Error("should not reach");
        },
      },
    });
    const cancelHandle = await rCancel.run({ agentId: "test", threadId: "t-cancel-paused", messages: [userMessage("u1", "hi")] });
    await cancelEntered.promise;
    await cancelHandle.cancel("user stop");
    assert.equal((await cancelHandle.result).status, "cancelled");
  });

  it("never saves when context preparation fails, cancels, or times out", async () => {
    const prepLoop: AgentLoop = {
      async execute(input) {
        await input.prepareModelContext!({ messages: input.messages, definition: input.definition, signal: input.signal });
        throw new Error("model should not run");
      },
    };
    for (const mode of ["fail", "cancel", "timeout"] as const) {
      const started = deferred(), ac = new AbortController();
      const { runtime, store } = makeRuntime({
        def: mode === "timeout" ? { ...definition, limits: { ...definition.limits, totalTimeoutMs: 20 } } : definition,
        loop: prepLoop,
        prepareModelContext: ({ signal }) => {
          if (mode === "fail") throw new AgentError({ code: "CONTEXT_PREPARE_FAILED", message: "failed", retryable: false, phase: "runtime" });
          started.resolve();
          return waitForAbort(signal);
        },
      });
      const handle = await runtime.run({ agentId: "test", threadId: `t-${mode}`, messages: [userMessage("u1", "hi")], signal: ac.signal });
      if (mode === "cancel") { await started.promise; ac.abort("cancel"); }
      const res = await handle.result;
      assert.equal(res.status, mode === "fail" ? "failed" : mode === "cancel" ? "cancelled" : "timed_out");
      if (mode === "fail") assert.equal(res.error?.code, "CONTEXT_PREPARE_FAILED");
      assert.equal(store.saveCount, 0);
    }
  });

  it("enforces entry validation, single-active-run conflict, stop-reason ordering, and commit boundary finality", async () => {
    const preAborted = new AbortController();
    preAborted.abort("stopped");
    const { runtime: rEntry, store: sEntry } = makeRuntime({ loop: { execute: async ({ messages }) => completedOutcome(messages) } });
    await assert.rejects(rEntry.run({ agentId: "test", threadId: "t", messages: [userMessage("u1", "hi")], signal: preAborted.signal }), hasAgentCode("RUN_CANCELLED"));
    assert.equal(sEntry.createCount, 0);
    for (const bad of [[], [userMessage("u1", "1"), userMessage("u2", "2")], [{ id: "a1", role: "assistant" as const, parts: [{ type: "text" as const, text: "x" }] }]]) {
      await assert.rejects(rEntry.run({ agentId: "test", threadId: "t", messages: bad }), hasAgentCode("INVALID_REQUEST"));
    }

    const createStarted = deferred(), createGate = deferred(), createAc = new AbortController();
    const createStore = new CountingStore();
    createStore.onCreate = async () => { createStarted.resolve(); await createGate.promise; };
    let loopCalls = 0;
    const { runtime: rCreate } = makeRuntime({ store: createStore, loop: { async execute() { loopCalls++; throw new Error("unreachable"); } } });
    const pendingRun = rCreate.run({ agentId: "test", threadId: "t-create", messages: [userMessage("u1", "hi")], signal: createAc.signal });
    await createStarted.promise;
    createAc.abort("abort during create");
    createGate.resolve();
    assert.equal((await (await pendingRun).result).status, "cancelled");
    assert.equal(loopCalls, 0);

    const runGate = deferred();
    const { runtime: rConflict } = makeRuntime({ loop: { async execute({ messages }) { await runGate.promise; return completedOutcome(messages); } } });
    const first = await rConflict.run({ agentId: "test", threadId: "same", messages: [userMessage("u1", "1")] });
    await assert.rejects(rConflict.run({ agentId: "test", threadId: "same", messages: [userMessage("u2", "2")] }), hasAgentCode("RUN_CONFLICT"));
    runGate.resolve();
    await first.result;

    const { runtime: rStopOrder, store: sStopOrder } = makeRuntime({
      def: { ...definition, limits: { ...definition.limits, totalTimeoutMs: 25 } },
      loop: { execute: ({ signal }) => waitForAbort(signal) },
    });
    const hCancelFirst = await rStopOrder.run({ agentId: "test", threadId: "t-cancel-first", messages: [userMessage("u1", "hi")] });
    await hCancelFirst.cancel("manual");
    assert.equal((await hCancelFirst.result).status, "cancelled");
    await new Promise((r) => setTimeout(r, 35));
    assert.equal((await sStopOrder.getRun(hCancelFirst.runId))?.status, "cancelled");

    const hTimeoutFirst = await rStopOrder.run({ agentId: "test", threadId: "t-timeout-first", messages: [userMessage("u1", "hi")] });
    assert.equal((await hTimeoutFirst.result).status, "timed_out");
    await hTimeoutFirst.cancel("late");
    assert.equal((await sStopOrder.getRun(hTimeoutFirst.runId))?.status, "timed_out");
    assert.equal(sStopOrder.saveCount, 0);

    const saveStarted = deferred(), saveGate = deferred(), saveStore = new CountingStore();
    saveStore.onSave = async () => { saveStarted.resolve(); await saveGate.promise; };
    const { runtime: rSave } = makeRuntime({
      store: saveStore,
      loop: { async execute({ messages, generateId }) { return completedOutcome([...messages, { id: generateId(), role: "assistant", parts: [{ type: "text", text: "saved" }] }], "saved"); } },
    });
    const hSave = await rSave.run({ agentId: "test", threadId: "t-save", messages: [userMessage("u1", "hi")] });
    await saveStarted.promise;
    await hSave.cancel("late");
    saveGate.resolve();
    assert.equal((await hSave.result).status, "completed");
    assert.equal((await saveStore.getMessages("t-save")).length, 2);
  });

  it("persists contiguous events, reloads history across runs, preserves history on failure/truncation, and handles notification vs transition faults", async () => {
    let seqId = 0, shouldFail = false;
    const seen: UIMessage[][] = [];
    const { runtime, store } = makeRuntime({
      idGenerator: () => `id-${++seqId}`,
      loop: {
        async execute({ emit, generateId, messages }) {
          if (shouldFail) throw new Error("model failed");
          seen.push(structuredClone(messages));
          await emit("step.started", { stepNumber: 1 });
          await emit("message.delta", { text: "hello" });
          return {
            text: "hello",
            messages: [...messages, { id: generateId(), role: "assistant", parts: [{ type: "text", text: "hello" }] }],
            steps: 1, usage: { inputTokens: 2, outputTokens: 1, totalTokens: 3 }, stopReason: "completed",
          };
        },
      },
    });

    const h1 = await runtime.run({ agentId: "test", threadId: "t-hist", messages: [userMessage("u1", "first")] });
    const events: AgentEvent[] = [];
    const collect = (async () => { for await (const e of h1.events) events.push(e); })();
    assert.equal((await h1.result).status, "completed");
    await collect;
    assert.deepEqual(events.map((e) => e.sequence), [1, 2, 3, 4]);
    assert.deepEqual(events.map((e) => e.type), ["run.started", "step.started", "message.delta", "run.completed"]);

    assert.equal((await (await runtime.run({ agentId: "test", threadId: "t-hist", messages: [userMessage("u2", "second")] })).result).status, "completed");
    assert.deepEqual(seen[1]?.map((m) => m.role), ["user", "assistant", "user"]);
    const committed = await store.getMessages("t-hist");
    assert.equal(committed.length, 4);

    shouldFail = true;
    assert.equal((await (await runtime.run({ agentId: "test", threadId: "t-hist", messages: [userMessage("u3", "fail")] })).result).status, "failed");
    assert.deepEqual(await store.getMessages("t-hist"), committed);

    const adapterModulePath = "../../ai-sdk-adapter/dist/index.js";
    const { AiSdkAgentLoop, InMemoryModelRegistry, ToolRegistry } = await import(adapterModulePath);
    const truncStore = new CountingStore();
    await truncStore.save("t-trunc", committed);
    truncStore.saveCount = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start" as const, warnings: [] },
            { type: "text-start" as const, id: "t1" }, { type: "text-delta" as const, id: "t1", delta: "partial" }, { type: "text-end" as const, id: "t1" },
            { type: "finish" as const, finishReason: { unified: "length" as const, raw: undefined }, usage: { inputTokens: { total: 3, noCache: 3, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 2, text: 2, reasoning: undefined } } },
          ],
        }),
      }),
    });
    const truncRuntime = new DefaultAgentRuntime({
      catalog: new InMemoryAgentCatalog([{ ...definition, model: "test" }]),
      loop: new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ test: model }), tools: new ToolRegistry() }),
      store: truncStore,
    });
    const truncRes = await (await truncRuntime.run({ agentId: "test", threadId: "t-trunc", messages: [userMessage("u4", "more")] })).result;
    assert.equal(truncRes.status, "failed");
    assert.equal(truncRes.error?.code, "MODEL_BAD_RESPONSE");
    assert.equal(truncStore.saveCount, 0);
    assert.deepEqual(await truncStore.getMessages("t-trunc"), committed);

    const notifStore = Object.assign(new CountingStore(), { failCompletedAppend: true });
    const { runtime: rNotif } = makeRuntime({
      store: notifStore,
      loop: { async execute({ messages, generateId }) { return completedOutcome([...messages, { id: generateId(), role: "assistant", parts: [{ type: "text", text: "ok" }] }]); } },
    });
    assert.equal((await (await rNotif.run({ agentId: "test", threadId: "t-notif", messages: [userMessage("u1", "1")] })).result).status, "completed");
    assert.equal((await (await rNotif.run({ agentId: "test", threadId: "t-notif", messages: [userMessage("u2", "2")] })).result).status, "completed");

    const transStore = Object.assign(new CountingStore(), { failCompletedTransition: true });
    const { runtime: rTrans } = makeRuntime({
      store: transStore,
      loop: { async execute({ messages, generateId }) { return completedOutcome([...messages, { id: generateId(), role: "assistant", parts: [{ type: "text", text: "ok" }] }]); } },
    });
    const hTrans = await rTrans.run({ agentId: "test", threadId: "t-trans", messages: [userMessage("u1", "1")] });
    await assert.rejects(hTrans.result, (e: unknown) => typeof e === "object" && e !== null && "data" in e && (e as { data?: { phase?: string } }).data?.phase === "storage");
    await assert.rejects(rTrans.run({ agentId: "test", threadId: "t-trans", messages: [userMessage("u2", "2")] }), hasAgentCode("RUN_CONFLICT"));
  });

  it("enforces SteeringMailbox bounds, idempotency, synchronous reservation, and persistence failure handling", async () => {
    const accepted: unknown[] = [];
    const mailbox = new SteeringMailbox(async (type, data) => { accepted.push({ type, data }); }, () => {});
    assert.equal((await mailbox.submit({ id: "bad id", text: "a" })).reason, "invalid");
    assert.equal((await mailbox.submit({ id: "long", text: "中".repeat(1366) })).reason, "invalid");
    await mailbox.submit({ id: "one", text: "a" });
    await mailbox.submit({ id: "one", text: "a" });
    assert.equal((await mailbox.submit({ id: "one", text: "b" })).reason, "conflict");
    assert.equal(accepted.length, 1);
    for (let i = 1; i < 8; i++) await mailbox.submit({ id: `id-${i}`, text: "a" });
    assert.equal((await mailbox.submit({ id: "ninth", text: "a" })).reason, "limit");
    assert.equal(mailbox.sealIfEmpty(), false);
    const drained = await mailbox.drain();
    assert.equal(drained.length, 8);
    assert.equal(mailbox.signal.aborted, false);
    for (const req of drained) await mailbox.applied(req, `msg-${req.id}`);
    assert.equal(mailbox.sealIfEmpty(), true);
    assert.equal((await mailbox.submit({ id: "late", text: "a" })).reason, "closed");

    const barrier = deferred();
    const events: unknown[] = [];
    const delayed = new SteeringMailbox(async (type, data) => {
      if (type === "run.steer.accepted") await barrier.promise;
      events.push({ type, data });
    }, () => {});
    const oldSignal = delayed.signal;
    let acked = false;
    const sub = delayed.submit({ id: "one", text: "new" }).then((v) => { acked = true; return v; });
    assert.deepEqual({ pending: delayed.hasPending(), aborted: oldSignal.aborted }, { pending: true, aborted: true });
    await Promise.resolve();
    assert.equal(acked, false);
    const closing = delayed.close("cancelled");
    barrier.resolve();
    await sub;
    await closing;
    assert.deepEqual(events, [
      { type: "run.steer.accepted", data: { id: "one", text: "new" } },
      { type: "run.steer.not_applied", data: { id: "one", reason: "cancelled" } },
    ]);

    let failed: unknown;
    const diskErr = new Error("disk full");
    const broken = new SteeringMailbox(async () => { throw diskErr; }, (v) => { failed = v; });
    await assert.rejects(broken.submit({ id: "one", text: "new" }), /disk full/);
    assert.equal(failed, diskErr);
    await broken.close("run_failed");
    assert.equal((await broken.submit({ id: "two", text: "other" })).reason, "closed");
  });
});
