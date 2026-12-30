import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { simulateReadableStream, type UIMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { AiSdkAgentLoop, InMemoryModelRegistry, ToolRegistry } from "@serika/ai-sdk-adapter";
import { JsonlAgentStore, type ContextCompactionStore, type MessageStore, type ThreadContextCompactionRecord } from "@serika/core";
import { createRuntimeApp } from "./app.js";
import { createCompactionChecklist, compactedRecentMessages } from "./compaction-records.js";
import { AUTO_CONSOLIDATION_SOURCE, nonConsolidationSlice } from "./consolidation.js";
import { createReferenceAssembler, expandMessageReferences, preparePrimaryContext, type ReferenceSource } from "./context-assembler.js";
import { blockLimits, fitMessage, fitSummaryLayer, maskOldestBlock, summaryText } from "./context-blocks.js";
import {
  availableInputTokens,
  CONTEXT_ESTIMATOR_VERSION,
  contextBudgetStatus,
  contextBudgetThresholds,
  defaultContextBudget,
  effectiveContextBudget,
  estimateContextBudget,
  estimateMessageTokens,
  estimateSerializedTokens,
  keepRecentCompactionUnits,
  MESSAGE_OVERHEAD_TOKENS,
  partitionMessagesForCompaction,
  splitMessageCompactionUnits,
  validateContextBudgetConfig,
} from "./context-budget.js";
import {
  compactPrefixHash,
  contextSummaryFailurePaths,
  contextSummaryPrompt,
  createAiSdkSummarizer,
  parseContextSummary,
  type ContextCompactionRecord,
  type ContextSummaryV2,
  type Summarizer,
} from "./context-compaction.js";
import { ContextCompactor, readContextDiagnostics, reconcilePublishedSummary } from "./context-compactor.js";
import { createExecutionRecordStore } from "./execution-record-store.js";
import { createForegroundTaskReference } from "./foreground-autonomy.js";
import { historyTools } from "./history-tools.js";
import { createMemoryExtraction } from "./memory-extraction.js";
import { memoryReadTools } from "./memory-read-tools.js";
import { createMemorySnapshotMessage, memorySnapshot } from "./memory-snapshot.js";
import { createMemoryStore } from "./memory-v7-store.js";
import { MEMORY_WRITE_RULES } from "./memory-write.js";
import { SKILL_INSTRUCTIONS_MAX_BYTES } from "./skill-catalog.js";
import { createThreadBackground } from "./thread-background.js";
import { createToolConfirmation } from "./tool-confirmation.js";
import { createTranscriptAccess } from "./transcript-access.js";

const user = (id: string, text: string): UIMessage => ({ id, role: "user", parts: [{ type: "text", text }] });
const assistant = (id: string, text: string): UIMessage => ({ id, role: "assistant", parts: [{ type: "text", text }] });
const summary: ContextSummaryV2 = {
  version: 2, goal: { text: "continue the task", evidenceMessageIds: ["u1"] },
  constraints: [], decisions: [], actions: [], pending: [], files: [], nextStep: null,
};
class FakeStore implements MessageStore, ContextCompactionStore {
  messages: UIMessage[] = []; records: ThreadContextCompactionRecord[] = [];
  async save(_t: string, messages: UIMessage[]) { this.messages = structuredClone(messages); }
  async getMessages() { return structuredClone(this.messages); }
  async appendContextCompaction(record: ThreadContextCompactionRecord) { this.records.push(structuredClone(record)); }
  async getContextCompactions() { return structuredClone(this.records); }
}
const budget32k = effectiveContextBudget(defaultContextBudget(), { provider: "mock", modelId: "mock", contextWindowTokens: 32_768, source: "configuration" });
const seed = (b = budget32k): UIMessage[] => [
  user("u1", "Continue the task"),
  ...Array.from({ length: 7 }, (_, i) => [user(`u${i + 2}`, "x".repeat(blockLimits(b).block * 2)), assistant(`a${i}`, "reply")]).flat(),
  user("current", "Continue"),
];
const make = (store: FakeStore, summarizer: Summarizer, extra: Partial<ConstructorParameters<typeof ContextCompactor>[0]> = {}) =>
  new ContextCompactor({ store, threadId: "thread-1", modelId: "mock", budget: budget32k, fixedContext: () => ({ instructions: "instructions", tools: [] }), summarizer, ...extra });
const sig = () => new AbortController().signal;
const settle = async (cond: () => boolean) => {
  const end = Date.now() + 5_000;
  while (!cond()) { if (Date.now() > end) throw new Error("Background did not settle"); await new Promise((r) => setImmediate(r)); }
};

describe("context budget & summary parsing", () => {
  it("computes decimal ceilings, validates config, and keeps tool calls/units intact across duplicate toolCallIds", () => {
    for (const mode of ["daily", "long-task"] as const) {
      const cfg = { ...defaultContextBudget(), ...(mode === "long-task" ? { inputBudgetTokens: 400_000, keepRecentTokens: 64_000, summaryMaxOutputTokens: 8_000 } : {}) };
      const ceiling = mode === "daily" ? 256_000 : 400_000;
      assert.equal(availableInputTokens(cfg), ceiling);
      assert.equal(validateContextBudgetConfig(cfg).ok, true);
      assert.equal(contextBudgetStatus(contextBudgetThresholds(cfg).triggerTokens, cfg), "compacting");
      assert.equal(contextBudgetStatus(ceiling + 1, cfg), "exceeded");
    }
    const daily = defaultContextBudget();
    for (const bad of [{ ...daily, inputBudgetTokens: 1_000_000 }, { ...daily, triggerRatio: 1.1 }, { ...daily, summaryInputChunkTokens: 23_999 }]) {
      assert.equal(validateContextBudgetConfig(bad).ok, false);
    }
    const legacy = { enabled: true, contextWindowTokens: 16_000, maxOutputTokens: 2_000, safetyMarginTokens: 500, keepRecentTokens: 2_000, summaryMaxOutputTokens: 500 };
    assert.equal(availableInputTokens(legacy), 13_500);
    assert.equal(contextBudgetThresholds(legacy).predictedGrowthTokens, 0);

    const est = estimateContextBudget({ instructions: "abcd", tools: [{ name: "r" }], messages: [user("u", "q")] }, { contextWindowTokens: 100, maxOutputTokens: 20, safetyMarginTokens: 10 });
    assert.equal(est.estimatorVersion, CONTEXT_ESTIMATOR_VERSION);
    assert.equal(est.breakdown.messages >= MESSAGE_OVERHEAD_TOKENS, true);
    assert.equal(estimateSerializedTokens("界"), 1);

    const toolMsg = (id: string, callId: string, state: "input-available" | "output-available"): UIMessage => ({
      id, role: "assistant",
      parts: [state === "output-available"
        ? { type: "dynamic-tool", toolName: "read_file", toolCallId: callId, state, input: {}, output: { ok: true } }
        : { type: "dynamic-tool", toolName: "read_file", toolCallId: callId, state, input: {} }],
    });
    const units = splitMessageCompactionUnits([user("u1", "x"), toolMsg("c", "id1", "input-available"), assistant("b", "mid"), toolMsg("r", "id1", "output-available"), assistant("a", "done")]);
    assert.deepEqual(units.map((u) => u.messages.map((m) => m.id)), [["u1"], ["c", "b", "r"], ["a"]]);
    const dupUnits = splitMessageCompactionUnits([user("u1", "1"), toolMsg("d1", "call_0", "output-available"), user("u2", "2"), toolMsg("d2", "call_0", "output-available")]);
    assert.deepEqual(dupUnits.map((u) => u.messages.map((m) => m.id)), [["u1"], ["d1"], ["u2"], ["d2"]]);
    const part = partitionMessagesForCompaction([user("ou", "o"), assistant("oa", "a"), user("cu", "c"), toolMsg("ct", "c2", "output-available")]);
    assert.equal(part.currentUserIndex, 2);
    const keep = keepRecentCompactionUnits(units, units[2]!.estimatedTokens);
    assert.deepEqual(keep.kept.map((u) => u.messages[0]?.id), ["a"]);
  });

  it("parses versioned JSON summaries strictly and passes finishReason through SDK summarizer", async () => {
    const model = new MockLanguageModelV3({ doStream: async ({ maxOutputTokens }) => {
      assert.equal(maxOutputTokens, 4096);
      return { stream: simulateReadableStream({ chunks: [
        { type: "stream-start" as const, warnings: [] },
        { type: "text-start" as const, id: "s" }, { type: "text-delta" as const, id: "s", delta: "{" }, { type: "text-end" as const, id: "s" },
        { type: "finish" as const, finishReason: { unified: "length" as const, raw: "length" }, usage: { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 4096, text: 4096, reasoning: undefined } } },
      ] }) };
    } });
    const res = await createAiSdkSummarizer(model).complete({ prompt: "fx", maxOutputTokens: 4096, signal: AbortSignal.timeout(5_000) });
    assert.equal(res.finishReason, "length");
    assert.equal(res.text, "{");

    const raw = JSON.stringify({ ...summary, decisions: [{ text: "d", source: "user", status: "confirmed" }], files: [{ path: "notes/plan.md", purpose: "p" }] });
    assert.equal(parseContextSummary(`\`\`\`json\n${raw}\n\`\`\``, ["u1"])?.version, 2);
    assert.equal(parseContextSummary(raw.replace('"version":2', '"version":"2"'), ["u1"])?.version, 2);
    const noVer = JSON.parse(raw) as Record<string, unknown>; delete noVer.version;
    assert.equal(parseContextSummary(JSON.stringify(noVer), ["u1"]), undefined);
    assert.equal(parseContextSummary("{", ["u1"]), undefined);
    assert.equal(parseContextSummary(JSON.stringify({ ...summary, goal: { text: "  ", evidenceMessageIds: ["u1"] } }), ["u1"]), undefined);
    assert.match(contextSummaryPrompt({ messages: [user("u1", "Continue")] }), /Start the object with "version": 2/);
    for (const key of ["constraints", "pending", "decisions", "actions", "files", "nextStep"]) {
      const missing = { ...summary } as Record<string, unknown>; delete missing[key];
      assert.equal(parseContextSummary(JSON.stringify(missing), ["u1"]), undefined, key);
    }
  });
});

describe("ContextCompactor, C5 borrowing/masking & duplicate toolCallId boundary", () => {
  it("reads uncommitted unknown effects from real receipts and masks old attachments without mutating originals", async () => {
    const root = await mkdtemp(join(tmpdir(), "cm-step5-"));
    try {
      const records = createExecutionRecordStore(root);
      await records.startRun({ runId: "int", threadId: "t1", phase: "primary" });
      for (const type of ["tool.call.requested", "tool.call.started"] as const) {
        await records.recordToolEvent("int", { id: type, type, runId: "int", threadId: "t1", sequence: 1, occurredAt: new Date(0).toISOString(), data: { toolCallId: "uncertain-write", toolName: "write_file", input: { path: "notes/report.md", content: "new" } } } as Parameters<typeof records.recordToolEvent>[1]);
      }
      await records.recoverInterrupted("t1");
      const perm = createToolConfirmation(new PassThrough()); perm.beginRun(true); perm.endRun();
      const old = user("old", "text"); old.parts.push({ type: "file", mediaType: "image/png", filename: "old.png", url: "data:OLD_BYTES" });
      const msgs = [old, user("next", "req")];
      assert.doesNotMatch(JSON.stringify(compactedRecentMessages(msgs, 0)), /OLD_BYTES/);
      const checklist = createCompactionChecklist({ messages: msgs, permissions: perm.snapshot(), runs: await createExecutionRecordStore(root).listRuns("t1") });
      assert.match(JSON.stringify(checklist), /uncertain-write.*write_file.*unknown/);
      assert.doesNotMatch(JSON.stringify(checklist), /OLD_BYTES/);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("compacts uncovered blocks, excludes synthetic extraction turns, rejects invalid summaries, and reconciles host receipts", async () => {
    const store = new FakeStore(); store.messages = seed();
    let calls = 0; const prompts: string[] = [];
    const compactor = make(store, { complete: async ({ prompt }) => { calls++; prompts.push(prompt); return { text: JSON.stringify({ ...summary, ...(prompt.includes("farIndex string") ? { farIndex: "Earlier" } : {}) }), usage: { inputTokens: 100, outputTokens: 20 } }; } });
    await compactor.prepare(store.messages, sig()); assert.equal(calls, 0);
    await compactor.runPending(sig()); assert.equal(compactor.backgroundError, undefined);
    assert.equal(store.records.length, 1);
    const reopened = make(store, { complete: async () => { throw new Error("must reuse"); } });
    assert.match(JSON.stringify(await reopened.prepare(store.messages, sig())), /Historical index/);
    assert.equal((await readContextDiagnostics(store, "thread-1", budget32k)).ok, true);

    // Invalid / truncated / source-changed summaries never advance
    for (const r of [{ text: "" }, { text: "bad" }, { text: "{}" }, { text: JSON.stringify(summary), finishReason: "length" as const }]) {
      const fs = new FakeStore(); fs.messages = seed();
      const c = make(fs, { complete: async () => r });
      await c.prepare(fs.messages, sig()); await c.runPending(sig());
      assert.equal(fs.records.length, 0); assert.ok(c.backgroundError);
    }
    const chgStore = new FakeStore(); chgStore.messages = seed();
    const chgComp = make(chgCompStore(chgStore), { complete: async () => { chgStore.messages[0] = user("u1", "changed"); return { text: JSON.stringify(summary) }; } });
    await chgComp.prepare(chgStore.messages, sig()); await chgComp.runPending(sig());
    assert.equal(chgStore.records.length, 0);

    // Host reconciliation retains denied/failed/unknown/completed and rejects invented files
    const msgs: UIMessage[] = [user("u1", "task"),
      { id: "d", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "write_file", toolCallId: "d", state: "output-error", input: { path: "r.md" }, errorText: "TOOL_DENIED: no" }] },
      { id: "f", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "write_file", toolCallId: "f", state: "output-error", input: { path: "r.md" }, errorText: "boom" }] },
      { id: "u", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "write_file", toolCallId: "u", state: "output-available", input: { path: "r.md" }, output: { value: 1 } }] },
      { id: "ok", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "write_file", toolCallId: "ok", state: "output-available", input: { path: "real.md" }, output: { ok: true, path: "real.md" } }] },
    ];
    const rec = reconcilePublishedSummary({ ...summary, files: [{ text: "f", path: "fake.md", purpose: "f", evidenceMessageIds: ["u1"] }] }, msgs, undefined);
    assert.deepEqual(rec.files.map((f) => f.path), ["real.md"]);
    assert.deepEqual(rec.actions.map((a) => a.status), ["not_executed", "failed", "unknown", "completed"]);

    // Synthetic extraction turns excluded while hash stays bound to physical prefix
    const synStore = new FakeStore(); synStore.messages = [...seed().slice(0, 2), { ...user("ext", "secret-batch"), metadata: { source: AUTO_CONSOLIDATION_SOURCE } }, assistant("ext-a", "secret-batch"), ...seed().slice(2)];
    const synComp = make(synStore, { complete: async ({ prompt }) => { assert.doesNotMatch(prompt, /secret-batch/); return { text: JSON.stringify(summary) }; } });
    await synComp.prepare(synStore.messages, sig()); await synComp.runPending(sig());
    assert.equal(synComp.backgroundError, undefined);
    const synRec = synStore.records[0] as unknown as ContextCompactionRecord;
    assert.equal(synRec.sourcePrefixHash, compactPrefixHash(synStore.messages, synRec.firstKeptMessageIndex));
    assert.deepEqual(nonConsolidationSlice([{ id: "cu", role: "user", metadata: { source: AUTO_CONSOLIDATION_SOURCE }, parts: [{ type: "text", text: "x" }] }, assistant("ca", "y")], 1, 2), []);

    // Array-shape normalizations & checklist overflow
    const normStore = new FakeStore(); normStore.messages = seed();
    const normComp = make(normStore, { complete: async () => ({ text: JSON.stringify({ ...summary, constraints: { text: "keep", evidenceMessageIds: ["u1"] } }) }) });
    await normComp.prepare(normStore.messages, sig()); await normComp.runPending(sig());
    assert.equal(normStore.records.length, 1);
    assert.deepEqual(contextSummaryFailurePaths(JSON.stringify({ ...summary, goal: [summary.goal] })), ["goal"]);
  });

  it("enforces C5 borrowing cap, emergency masking of protected units, and duplicate/dangling toolCallId safety", async () => {
    // Borrowing cap & opaque far index preservation
    const limits = blockLimits(budget32k);
    const borrowLimit = Math.floor(limits.recent / 2);
    const capStore = new FakeStore();
    capStore.messages = [user("old", "req"), assistant("old-a", "done"), user("req", "go"), ...Array.from({ length: 200 }, (_, i): UIMessage => ({ id: `f-${i}`, role: "assistant", parts: [{ type: "dynamic-tool", toolName: "shell_exec", toolCallId: `f-${i}`, state: "output-error", input: {}, errorText: "err ".repeat(20) }] })), user("cur", "next")];
    capStore.records.push({ v: 2, type: "thread.context.compacted", threadId: "thread-1", id: "cap", previousCompactionId: null, firstKeptMessageIndex: 2, firstKeptMessageId: "req", sourcePrefixHash: compactPrefixHash(capStore.messages, 2), summary: { ...summary, goal: { text: "x".repeat((limits.totalSummary + borrowLimit) * 2), evidenceMessageIds: ["old"] } }, consolidationExcluded: true, strategyVersion: "summary-json/v2", modelId: "mock", createdAt: new Date(0).toISOString(), metrics: { estimatedInputBefore: 100, estimatedInputAfter: 50, durationMs: 1, attempts: 1 } } as unknown as ThreadContextCompactionRecord);
    const capComp = make(capStore, { complete: async () => { throw new Error("no model"); } });
    await assert.rejects(capComp.prepare(capStore.messages, sig()), /capped C5/);
    const diag = await capComp.getDiagnostics();
    assert.ok(diag.ok && diag.value.lastPreparation?.summaryLayer?.borrowedTokens === borrowLimit);

    const opaque = { firstKeptMessageIndex: 2, summary, layers: { recent: [{ firstMessageId: "u1", lastMessageId: "a1", timeRange: [null, null], summary }], index: [{ firstMessageId: "o1", lastMessageId: "o9", timeRange: [null, null], text: "index".repeat(2000) }] } } as ContextCompactionRecord;
    const fitted = fitSummaryLayer(opaque, 1055);
    assert.equal(fitted.fits, false);
    assert.equal(JSON.stringify(fitted.message).includes(opaque.layers!.index[0]!.text), true);

    // Duplicate toolCallId across boundary + dangling toolCall check via AiSdkAgentLoop
    const dupStore = new FakeStore();
    const oldCall: UIMessage = { id: "old-t", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "read_file", toolCallId: "call_0", state: "output-available", input: {}, output: { ok: true } }] };
    const splitCall: UIMessage = { id: "fw-c", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "write_file", toolCallId: "fw", state: "input-available", input: { path: "u.txt" } }] };
    const splitRes: UIMessage = { id: "fw-r", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "write_file", toolCallId: "fw", state: "output-error", input: { path: "u.txt" }, errorText: "TOOL_OUTCOME_UNKNOWN: lost" }] };
    const reused: UIMessage = { id: "new-t", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "read_file", toolCallId: "call_0", state: "output-available", input: {}, output: { ok: true } }] };
    dupStore.messages = [user("u0", "old"), oldCall, user("pad1", "x".repeat(48_000)), assistant("pa1", "ok"), splitCall, splitRes, user("pad2", "y".repeat(48_000)), reused, user("cur", "go")];
    dupStore.records.push({ v: 2, type: "thread.context.compacted", threadId: "thread-1", id: "r1", previousCompactionId: null, firstKeptMessageIndex: 4, firstKeptMessageId: "fw-c", sourcePrefixHash: compactPrefixHash(dupStore.messages, 4), summary, consolidationExcluded: true, strategyVersion: "summary-json/v2", modelId: "mock", createdAt: new Date(0).toISOString(), metrics: { estimatedInputBefore: 100, estimatedInputAfter: 50, durationMs: 1, attempts: 1 } } as unknown as ThreadContextCompactionRecord);
    const prep = await make(dupStore, { complete: async () => { throw new Error("no model"); } }).prepare(dupStore.messages, sig());
    assert.equal(prep.some((m) => m.id === oldCall.id), false);
    assert.equal(prep.some((m) => m.id === reused.id), true);

    const floorStore = new FakeStore();
    floorStore.messages = [user("u-c", "c"), splitCall, splitRes, user("b1", "x".repeat(48_000)), assistant("a1", "k"), user("b2", "y".repeat(48_000)), assistant("a2", "k"), user("p", "ans")];
    const observedIds: string[] = [];
    const model = new MockLanguageModelV3({ doStream: async ({ prompt }) => {
      const seen = new Set<string>();
      for (let i = 0; i < prompt.length; i++) {
        const m = prompt[i]!;
        if (m.role === "assistant" && Array.isArray(m.content)) {
          const ids = m.content.filter((p) => p.type === "tool-call").map((p) => p.toolCallId);
          for (const id of ids) { assert.equal(seen.has(id), false); seen.add(id); observedIds.push(id); }
          if (ids.length) assert.equal(prompt[i + 1]?.role, "tool");
        }
      }
      return { stream: simulateReadableStream({ chunks: [
        { type: "stream-start" as const, warnings: [] }, { type: "text-start" as const, id: "t" }, { type: "text-delta" as const, id: "t", delta: "ok" }, { type: "text-end" as const, id: "t" },
        { type: "finish" as const, finishReason: { unified: "stop" as const, raw: undefined }, usage: { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } } },
      ] }) };
    } });
    const loop = new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ test: model }), tools: new ToolRegistry([]) });
    const outcome = await loop.execute({ definition: { id: "p", version: "1", model: "test", instructions: "i", tools: [], limits: { maxSteps: 2, stepTimeoutMs: 5_000, totalTimeoutMs: 10_000 } }, messages: floorStore.messages, signal: sig(), generateId: () => "r1", prepareModelContext: ({ messages, signal: s }) => make(floorStore, { complete: async () => { throw new Error("no model"); } }).prepare(messages, s), emit: async () => {} });
    assert.equal(outcome.stopReason, "completed");
    assert.deepEqual(observedIds, ["fw"]);
    assert.equal(maskOldestBlock([user("t1", "1"), assistant("a1", "c"), { id: "p", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "read_file", toolCallId: "o", state: "input-available", input: {} }] }, user("t2", "2"), assistant("a2", "d")], 2, 100), 2);
  });
});

function chgCompStore(s: FakeStore) { return s; }

describe("background compaction, privacy exclusions, five-layer references & assembler", () => {
  it("retains unpublished blocks below trigger, cancels cleanly, excludes privacy messages, and converges pure consolidation blocks", async () => {
    const root = await mkdtemp(join(tmpdir(), "cm6-bg-"));
    try {
      const store = new JsonlAgentStore({ directory: join(root, "tr") });
      const limits = blockLimits(budget32k);
      const msgs: UIMessage[] = [];
      for (let i = 0; i < 7; i++) msgs.push(user(`u${i}`, `r${i}: ` + "x".repeat(limits.block)), assistant(`a${i}`, "ok"));
      msgs.push(user("cur", "go"));
      await store.save("t", msgs);
      let calls = 0; let release!: () => void;
      const comp = new ContextCompactor({ store, threadId: "t", modelId: "f", budget: budget32k, fixedContext: () => ({ instructions: "s", tools: [] }), summarizer: { complete: async ({ signal }) => { calls++; await new Promise<void>((r) => { release = r; signal.addEventListener("abort", () => r(), { once: true }); }); return { text: JSON.stringify(summary) }; } } });
      const prep = await comp.prepare(msgs, sig());
      assert.equal(calls, 0); assert.equal(comp.pending, true);
      assert.equal(estimateContextBudget({ instructions: "s", tools: [], messages: prep }, budget32k).inputTokens <= availableInputTokens(budget32k), true);
      const job = comp.runPending(sig()); await settle(() => calls > 0);
      await comp.pause(); release(); await job;
      assert.equal((await store.getContextCompactions("t")).length, 0);
      await comp.close();

      // Privacy exclusions survive restart & redact memory/snapshots/search/reads
      const pStore = new JsonlAgentStore({ directory: join(root, "priv") });
      const mem = createMemoryStore(join(root, "memory.json"), null);
      const secret = "Secret preference alpha";
      assert.equal((await mem.writeV7!([{ operation: "add", scope: { kind: "user" }, text: secret, category: "preference", source: { kind: "conversation", threadId: "p", messageId: "src", quote: secret, sentAt: null } }])).ok, true);
      await pStore.save("p", [user("src", secret), { ...user("later", "Continue"), metadata: { contextSnapshot: [assistant("stale", secret)] } }]);
      const access = createTranscriptAccess({ store: pStore, threadId: "p", memory: mem, invalidated() {} });
      await access.exclude({ messageId: "src", reason: "privacy" });
      assert.doesNotMatch(JSON.stringify(await access.read()), /Secret preference alpha/);
      const mRead = await mem.readV7!(); assert.equal(mRead.ok && mRead.value.entries[0]?.state === "retracted", true);
      const tools = historyTools(access, budget32k);
      assert.equal(tools.length, 1);
      assert.equal(tools[0]!.metadata.name, "history_read");
      const hSchema = tools[0]!.tool.inputSchema as unknown as { safeParse(v: unknown): { success: boolean } };
      for (const bad of [{}, { query: "a", id: "src" }, { query: "a", toolCallId: "c1" }, { query: "a", end: 10 }, { number: 1, start: 5, end: 5 }]) {
        assert.equal(hSchema.safeParse(bad).success, false);
      }
      const sr = await tools[0]!.tool.execute!({ query: secret, start: 0 } as never, { toolCallId: "r", messages: [], context: undefined, abortSignal: sig() });
      assert.doesNotMatch(JSON.stringify(sr), /Secret preference alpha/);
      const rr = await tools[0]!.tool.execute!({ id: "src" } as never, { toolCallId: "r2", messages: [], context: undefined, abortSignal: sig() });
      assert.doesNotMatch(JSON.stringify(rr), /Secret preference alpha/);
      assert.match(JSON.stringify(rr), /\[Message src excluded\.\]/);

      // Oversized message keeps head/tail + history_read placeholder
      const big = user("big", "HEAD" + "x".repeat(100_000) + "TAIL");
      assert.match(JSON.stringify(fitMessage(big, 1024)), /HEAD.*history_read.*TAIL/s);

      // Pure auto-consolidation block converges finitely without starving memory extraction
      const cStore = new JsonlAgentStore({ directory: join(root, "cons") });
      const cMem = createMemoryStore(join(root, "cons-mem.json"), null);
      const cMsgs: UIMessage[] = [
        { id: "cu", role: "user", metadata: { source: AUTO_CONSOLIDATION_SOURCE }, parts: [{ type: "text", text: "AUTO_PAYLOAD:" + "c".repeat(limits.block) }] },
        assistant("ca", '{"outcomes":[]}' + "r".repeat(limits.block)),
        user("u0", "我习惯用深色主题 " + "x".repeat(limits.block)), assistant("a0", "noted " + "y".repeat(limits.block)),
        user("u1", "next " + "z".repeat(limits.block)), assistant("a1", "ok " + "w".repeat(limits.block)), user("cur", "go"),
      ];
      await cStore.save("t", cMsgs);
      let sCalls = 0;
      const cComp = new ContextCompactor({ store: cStore, threadId: "t", modelId: "f", budget: budget32k, fixedContext: () => ({}), onMask: (id) => cExt.afterMask(id), summarizer: { complete: async ({ prompt }) => { sCalls++; assert.doesNotMatch(prompt, /AUTO_PAYLOAD/); return { text: JSON.stringify(summary) }; } } });
      const cExt = createMemoryExtraction({ store: cMem, threadId: "t", getMessages: () => cStore.getMessages("t"), budget: budget32k, updated() {}, model: new MockLanguageModelV3({ doGenerate: async () => ({ content: [{ type: "text", text: JSON.stringify({ proposals: [], outcomes: [{ messageId: "u0", status: "no_memory" }] }) }], finishReason: { unified: "stop", raw: undefined }, usage: { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } }, warnings: [] }) }) });
      const bg = createThreadBackground(cComp, cExt);
      await cComp.prepare(cMsgs, sig());
      bg.idle();
      await settle(() => !cComp.pending && cExt.diagnostics().completed >= 1 && !cExt.diagnostics().running);
      await bg.close();
      assert.equal(sCalls >= 1 && sCalls <= 3, true);
    } finally { await rm(root, { recursive: true, force: true }); }
  });

  it("handles five-layer references, instruction budget, snapshot pins, and read rechecks", async () => {
    let rev = 1;
    const src: ReferenceSource = { name: "memory", slots: ["memory"], collect: () => ({ messages: { memory: createMemorySnapshotMessage(memorySnapshot([{ id: "fact", text: `v-${rev}`, revision: rev, enabled: true }], { now: new Date(0) }), null) } }) };
    const asm = createReferenceAssembler([src]);
    const old = user("legacy", "old"); const first = user("first", "1");
    const obs = { passthrough() {}, referencesFailed(e: unknown) { throw e; }, compactionFailed(e: unknown) { throw e; }, published() {} };
    const one = await preparePrimaryContext({ references: asm, messages: [old, first], signal: sig(), currentUserId: "first", compactor: undefined, observer: obs });
    const saved = asm.annotate([old, first]);
    assert.equal(old.metadata, undefined);
    rev = 2;
    const two = await preparePrimaryContext({ references: asm, messages: [...saved, user("second", "2")], signal: sig(), currentUserId: "second", compactor: undefined, observer: obs });
    assert.deepEqual(two.slice(0, one.length), one);
    assert.match(JSON.stringify(two.at(-1)), /invalidated.*fact.*v-2/);

    // Foreground task restored only after compaction
    const orig = user("req", "do");
    const fAsm = createReferenceAssembler([{ name: "fg", slots: ["foreground-task"], collect: () => ({ messages: { "foreground-task": createForegroundTaskReference(orig, [orig]) } }) }]);
    const after = await preparePrimaryContext({ references: fAsm, messages: [orig], signal: sig(), currentUserId: "req", compactor: { effectiveReferencePrefix: [], prepare: async () => [] }, observer: obs });
    assert.equal(after.at(-1)?.id, "runloom-foreground-task");
    assert.deepEqual(expandMessageReferences([orig])[0], orig);

    // Snapshot budget & disabled/retracted read recheck + instruction budget
    const snap = memorySnapshot([{ id: "large", text: "x".repeat(4096), enabled: true }, { id: "pin", text: "pinned", pinned: true, enabled: true }, { id: "off", text: "off", enabled: false }], { now: new Date() });
    assert.deepEqual(snap.entries.map((e) => e.id), ["pin"]);
    assert.equal(snap.truncated, true);

    const root = await mkdtemp(join(tmpdir(), "serika-5l-"));
    try {
      const ws = join(root, "ws"); await mkdir(ws);
      const mem = createMemoryStore(join(ws, ".runloom/memory.json"), "p");
      const docId = randomUUID();
      assert.equal((await mem.changeLibrary!({ operation: "save-document", id: docId, title: "doc", text: "DISABLED_SECRET", folderId: null, expectedRevision: 0, entries: [] })).ok, true);
      const mat = await mem.readReferenceMaterial!(sig(), new Date()); assert.ok(mat.ok);
      const docEntry = mat.value.entries.find((e) => e.text === "DISABLED_SECRET")!;
      assert.equal((await mem.update(docEntry.id, { expectedRevision: docEntry.revision!, enabled: false })).ok, true);
      const readRes = await (memoryReadTools({ store: mem, dreaming: undefined, threadId: "t" })[0]!.tool.execute as unknown as (i: { id: string }, o: { toolCallId: string; messages: never[]; abortSignal: AbortSignal }) => Promise<{ ok: boolean }>)({ id: docId }, { toolCallId: "r", messages: [], abortSignal: sig() });
      assert.equal(readRes.ok, false);

      const cfg = join(root, "config.json");
      await writeFile(cfg, JSON.stringify({ version: 2, authorizedDirectories: [{ path: ws, access: "readwrite" }], modules: { memory: { enabled: true, autoConsolidate: true } } }));
      const app = await createRuntimeApp({ directory: join(root, "t"), assistant: { dataDirectory: join(ws, ".runloom"), threadId: "t", configPath: cfg }, modelAlias: "m", model: new MockLanguageModelV3({}), output: new PassThrough(), env: {}, cwd: root });
      try {
        assert.ok(app.memoryStore);
        assert.equal(Buffer.byteLength(MEMORY_WRITE_RULES) <= SKILL_INSTRUCTIONS_MAX_BYTES, true);
        assert.match(MEMORY_WRITE_RULES, /嗯 and 好吧/);
      } finally { app.dispose(); }
    } finally { await rm(root, { recursive: true, force: true }); }
  });
});
