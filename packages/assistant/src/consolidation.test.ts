import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { UIMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { waitForConsolidationHandoff } from "./consolidation-lifecycle.js";
import {
  AUTO_CONSOLIDATION_SOURCE,
  consolidateMessages,
  findCommittedUserMessage,
  isExactUserQuote,
  isMemoryConsolidationExcluded,
  MAX_CONSOLIDATION_TOOL_EVIDENCE_BYTES,
  MAX_CONSOLIDATION_TURNS,
  selectIncrementalConsolidationTurns,
  withoutConsolidationTurns,
} from "./consolidation.js";
import { DEFAULT_CONTEXT_BUDGET_CONFIG, defaultContextBudget } from "./context-budget.js";
import { createExecutionRecordStore } from "./execution-record-store.js";
import { createMemoryExtraction, extractionThreshold } from "./memory-extraction.js";
import { createMemoryStore } from "./memory-v7-store.js";
import { ModelCallLog } from "./model-call-log.js";
import { observeModelUsage } from "./model-usage-observer.js";

const msg = (id: string, role: UIMessage["role"], parts: UIMessage["parts"], metadata?: unknown): UIMessage =>
  metadata === undefined ? { id, role, parts } : { id, role, parts, metadata };
const user = (id: string, text = id): UIMessage => msg(id, "user", [{ type: "text", text }]);
const assistant = (id: string, text = id): UIMessage => msg(id, "assistant", [{ type: "text", text }]);
const autoReq = (id: string): UIMessage => msg(id, "user", [{ type: "text", text: "请整理" }], { source: AUTO_CONSOLIDATION_SOURCE });
const prepRes = (id: string, output: unknown): UIMessage => msg(id, "assistant", [{
  type: "dynamic-tool", toolName: "memory_prepare_consolidation", toolCallId: id, state: "output-available", input: { mode: "incremental" }, output,
}]);

describe("consolidation material selection & provenance", () => {
  it("filters extraction turns without deleting user JSON or neighboring replies", () => {
    const input = [
      user("u1", '输出 {"batchId":"example"}'), assistant("a1", "正常回复"),
      autoReq("extract"), assistant("result", '{"batchId":"internal"}'),
      user("u2", "继续"), assistant("a2", "下一轮回复"),
    ];
    assert.deepEqual(withoutConsolidationTurns(input).map((m) => m.id), ["u1", "a1", "u2", "a2"]);
    assert.equal(input.length, 6);
  });

  it("selects recent user-started turns only, drops tool/assistant text, and validates range", () => {
    const many = Array.from({ length: MAX_CONSOLIDATION_TURNS + 2 }, (_, i) => [user(`u-${i}`), assistant(`a-${i}`)]).flat();
    many.push(autoReq("auto"), assistant("auto-a", "s"), user("newest"), assistant("newest-a"));
    const res = consolidateMessages(many);
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.equal(res.turns.length, MAX_CONSOLIDATION_TURNS);
    assert.equal(res.turns.at(-1)?.messages[0]?.id, "newest");
    assert.equal(res.turns.flatMap((t) => t.messages).some((m) => m.id.startsWith("auto")), false);

    const mixed: UIMessage[] = [
      msg("sys", "system", [{ type: "text", text: "p" }]),
      msg("u0", "user", [
        { type: "text", text: "one agent" },
        { type: "dynamic-tool", toolName: "web_search", toolCallId: "c1", state: "output-available", input: {}, output: { text: "SECRET" } },
      ]),
      assistant("a0", "ASSISTANT_TEXT"),
    ];
    const mRes = consolidateMessages(mixed);
    assert.equal(mRes.ok, true);
    if (!mRes.ok) return;
    assert.equal(JSON.stringify(mRes).includes("SECRET"), false);
    assert.equal(JSON.stringify(mRes).includes("ASSISTANT_TEXT"), false);
    assert.equal(consolidateMessages([], 0).ok, false);
    assert.equal(consolidateMessages([], 9).ok, false);
  });

  it("selects incremental turns after committed markers, excludes memory-tool turns, and bounds tool evidence", () => {
    const denied = msg("denied", "assistant", [{
      type: "dynamic-tool", toolName: "memory_prepare_consolidation", toolCallId: "d", state: "output-error", input: {}, errorText: "TOOL_DENIED: no",
    }]);
    const list: UIMessage[] = [
      user("before"), autoReq("ok"), prepRes("ok-r", { ok: true, turns: [], memories: [] }),
      user("after-ok"), autoReq("no-call"), assistant("no-call-a", "无"),
      user("after-no"), autoReq("fail"), prepRes("fail-r", { ok: false, error: { code: "READ_FAILED" } }),
      user("after-fail"), autoReq("den"), denied, user("after-den"),
      user("mem"), msg("mem-a", "assistant", [{ type: "dynamic-tool", toolName: "memory_list", toolCallId: "m", state: "output-available", input: {}, output: { ok: true, entries: [] } }]),
    ];
    const inc = selectIncrementalConsolidationTurns(list);
    assert.equal(inc.bootstrap, false);
    assert.deepEqual(inc.turns.map((t) => t.user.messageId), ["after-ok", "after-no", "after-fail", "after-den"]);

    const big: UIMessage[] = [
      user("u1", "keep one agent"),
      msg("a1", "assistant", [
        { type: "text", text: "ok" },
        { type: "dynamic-tool", toolName: "read_file", toolCallId: "r1", state: "output-available", input: {}, output: `${"中".repeat(2_000)}tail` },
        { type: "dynamic-tool", toolName: "write_file", toolCallId: "d1", state: "output-error", input: {}, errorText: "TOOL_DENIED: no" },
      ]),
    ];
    const turn = selectIncrementalConsolidationTurns(big).turns[0]!;
    assert.equal(turn.tools[0]?.truncated, true);
    assert.equal(Buffer.byteLength(turn.tools[0]!.content, "utf8") <= MAX_CONSOLIDATION_TOOL_EVIDENCE_BYTES, true);
    assert.equal(turn.tools[1]?.outcome, "denied");
  });

  it("honors opt-out, resolves committed user ids, rejects duplicates/non-users, and enforces exact quotes", () => {
    const excluded = msg("priv", "user", [{ type: "text", text: "secret" }], { memoryConsolidation: "exclude" });
    const pub = user("pub", "public");
    assert.equal(isMemoryConsolidationExcluded(excluded), true);
    assert.equal(isMemoryConsolidationExcluded(msg("a", "assistant", [{ type: "text", text: "s" }], { memoryConsolidation: "exclude" })), false);
    assert.equal(findCommittedUserMessage([excluded, pub], "priv"), undefined);
    assert.deepEqual(findCommittedUserMessage([excluded, pub], "pub"), { id: "pub", role: "user", text: "public" });
    assert.equal(findCommittedUserMessage([user("dup", "a"), user("dup", "b")], "dup"), undefined);
    assert.equal(findCommittedUserMessage([assistant("asst", "x"), autoReq("auto"), user("empty", "")], "asst"), undefined);
    assert.equal(findCommittedUserMessage([autoReq("auto")], "auto"), undefined);
    assert.equal(findCommittedUserMessage([user("empty", "")], "empty"), undefined);

    assert.equal(isExactUserQuote("I prefer one agent", "one agent"), true);
    assert.equal(isExactUserQuote("I prefer one agent", "one  agent"), false);
    assert.equal(isExactUserQuote("I prefer one agent", "One agent"), false);
    assert.equal(isExactUserQuote("I prefer one agent", " "), false);
  });

  it("times out handoff without treating cancel request as completion, computes thresholds, and logs consolidation usage", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((r) => { finish = r; });
    assert.equal(await waitForConsolidationHandoff(pending, 10), false);
    finish();
    assert.equal(await waitForConsolidationHandoff(pending, 10), true);

    assert.equal(extractionThreshold({ ...DEFAULT_CONTEXT_BUDGET_CONFIG, safetyMarginTokens: 2_048 }), 3_328);
    assert.equal(extractionThreshold(defaultContextBudget()), 31_999);

    const root = await mkdtemp(join(tmpdir(), "cm4-ext-"));
    const messages: UIMessage[] = [user("u", "我喝咖啡不加糖。" + "x".repeat(4_000)), assistant("a", "y".repeat(4_000))];
    let updated!: () => void;
    const done = new Promise<void>((r) => { updated = r; });
    const usage = { inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } };
    const model = new MockLanguageModelV3({ doGenerate: async (opts) => {
      assert.equal(opts.tools?.length ?? 0, 0);
      return { content: [{ type: "text", text: JSON.stringify({ proposals: [{ operation: "add", scope: "user", category: "preference", text: "我喝咖啡不加糖", sourceMessageId: "u", sourceQuote: "我喝咖啡不加糖", identity: { subject: "user", attribute: "coffee", value: "不加糖" } }], outcomes: [{ messageId: "u", status: "extracted" }] }) }], finishReason: { unified: "stop", raw: undefined }, usage, warnings: [] };
    } });
    const store = createMemoryStore(join(root, ".runloom/memory.json"), null);
    const extraction = createMemoryExtraction({
      store, threadId: "t", getMessages: async () => messages, updated,
      model: observeModelUsage(model, { records: createExecutionRecordStore(root), threadId: "t", enabled: () => true, callLog: new ModelCallLog(root), scope: () => ({ purpose: "memory_consolidation" }) }),
      budget: { ...DEFAULT_CONTEXT_BUDGET_CONFIG, summaryMaxOutputTokens: 1_024 },
    });
    try {
      extraction.idle();
      await done;
      await extraction.pause();
      const doc = await store.readV7!(); assert.ok(doc.ok);
      assert.equal(doc.value.entries.length, 1);
      assert.equal(doc.value.progress[0]?.throughMessageId, "u");
      assert.equal(extraction.diagnostics().completed, 1);
    } finally { await extraction.close(); await rm(root, { recursive: true, force: true }); }
  });
});
