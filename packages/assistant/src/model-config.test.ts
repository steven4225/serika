import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { APICallError, asSchema, generateText, simulateReadableStream, streamText, tool, type UIMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";
import { AiSdkAgentLoop, InMemoryModelRegistry, ToolRegistry } from "@serika/ai-sdk-adapter";
import { AgentError, DefaultAgentRuntime, hashCanonicalJson, InMemoryAgentCatalog, InMemoryAgentStore, type AgentEvent } from "@serika/core";
import { createRuntimeApp } from "./app.js";
import { availableInputTokens, DEFAULT_CONTEXT_BUDGET_CONFIG, defaultContextBudget, effectiveContextBudget, estimateContextBudget, estimateSerializedTokens, validateContextBudgetConfig } from "./context-budget.js";
import { createDemoModel } from "./demo-model.js";
import { EXECUTION_RECORD_FILE, ExecutionRecordStore } from "./execution-record-store.js";
import { ModelCallLog, modelInputSegments } from "./model-call-log.js";
import { configureCliModel, findBackgroundModelPreset, inspectCliModelConfig, inspectModelPresets, resolveAssistantModel, resolveModelContextWindow } from "./model-config.js";
import { modelToolContext } from "./model-tool-context.js";
import { observeModelUsage } from "./model-usage-observer.js";
import { estimatedModelCost, validModelCall, validModelPrice, type ModelCallRecord, type ModelPurpose } from "./model-usage.js";
import { createNoProgressGuard } from "./no-progress-guard.js";
import { createScheduledDemoModel } from "./task-worker-entry.js";
import { parseTuiModuleConfig, readTuiModuleConfig } from "./tui-module-config.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });
const makeDir = async (prefix = "serika-mdl-") => { const d = await mkdtemp(join(tmpdir(), prefix)); dirs.push(d); return d; };
const sse = (delta: object, finishReason = "stop") => new Response(
  [
    { id: "c", choices: [{ index: 0, delta, finish_reason: null }] },
    { id: "c", choices: [{ index: 0, delta: {}, finish_reason: finishReason }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
  ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
  { headers: { "content-type": "text/event-stream" } },
);
const usage = { inputTokens: { total: 100, noCache: 60, cacheRead: 30, cacheWrite: 10 }, outputTokens: { total: 20, text: 20, reasoning: undefined } };
const price = { provider: "mock", modelId: "mock-model-id", currency: "CNY", inputPerMillion: 2, outputPerMillion: 4, cacheReadPerMillion: 0.2, cacheWritePerMillion: 3 };
const at = new Date("2026-10-20T16:00:00.000Z");
const callRec = (id: string, purpose: ModelPurpose = "chat"): ModelCallRecord => ({
  id, threadId: "thread", purpose, provider: price.provider, modelId: price.modelId, startedAt: at.toISOString(), finishedAt: null, status: "pending", usage: {},
});
const genRes = (text: string) => ({ content: [{ type: "text" as const, text }], finishReason: { unified: "stop" as const, raw: undefined }, usage, warnings: [] });

describe("model config, presets & context window resolution", () => {
  it("isolates provider credentials, supports endpoints/overrides, and never silently falls back", async () => {
    for (const f of [createDemoModel, createScheduledDemoModel]) {
      const m = f();
      assert.deepEqual(configureCliModel(() => m, {}), { modelAlias: "mock/default", model: m });
    }
    assert.throws(() => configureCliModel(createDemoModel, { RUNLOOM_MODEL: "unknown" }), /Unsupported RUNLOOM_MODEL/);
    assert.throws(() => configureCliModel(createDemoModel, { RUNLOOM_MODEL: "deepseek", MINIMAX_API_KEY: "wrong" }), /DEEPSEEK_API_KEY is required/);
    assert.throws(() => configureCliModel(createDemoModel, { RUNLOOM_MODEL: "command-code", DEEPSEEK_API_KEY: "wrong" }), /COMMAND_CODE_API_KEY is required/);
    assert.equal(inspectCliModelConfig({ RUNLOOM_MODEL: "command-code", COMMAND_CODE_API_KEY: "k" }).credential, "present");
    assert.equal(inspectCliModelConfig({ RUNLOOM_MODEL: "command-code", DEEPSEEK_API_KEY: "k" }).credential, "missing");

    for (const s of [
      { env: { RUNLOOM_MODEL: "minimax-m3", MINIMAX_API_KEY: "k" }, url: "https://api.minimax.io/v1/chat/completions", modelId: "MiniMax-M3", thinking: undefined },
      { env: { RUNLOOM_MODEL: "deepseek", DEEPSEEK_API_KEY: "k", DEEPSEEK_BASE_URL: "https://ds.test/v1", DEEPSEEK_MODEL_ID: "ds-pro" }, url: "https://ds.test/v1/chat/completions", modelId: "ds-pro", thinking: { type: "disabled" } },
      { env: { RUNLOOM_MODEL: "command-code", COMMAND_CODE_API_KEY: "k" }, url: "https://api.commandcode.ai/provider/v1/chat/completions", modelId: "deepseek/deepseek-v4.1-flash", thinking: { type: "disabled" } },
    ]) {
      let calls = 0;
      const cfg = configureCliModel(createDemoModel, s.env, { fetch: async (u, init) => {
        calls++; assert.equal(String(u), s.url);
        const body = JSON.parse(String(init?.body));
        assert.equal(body.model, s.modelId);
        assert.deepEqual(body.thinking, s.thinking);
        return sse({ role: "assistant", content: "ok" });
      } });
      assert.equal(await streamText({ model: cfg.model, prompt: "hi", maxRetries: 0 }).text, "ok");
      assert.equal(calls, 1);
    }
  });

  it("resolves named thinking presets, replays reasoning_content, keeps background non-thinking, and clamps context windows", async () => {
    assert.throws(() => parseTuiModuleConfig({ version: 2, modules: {}, models: { activePreset: "x", presets: [{ id: "x", provider: "deepseek", modelId: "m", contextWindowTokens: 128_000, apiKey: "sk-leak" }] } }), /Invalid TUI config schema/);
    const parsed = parseTuiModuleConfig({ version: 2, modules: {}, models: { activePreset: "cc-think", presets: [
      { id: "ds-32k", label: "32K", provider: "deepseek", modelId: "deepseek-chat", contextWindowTokens: 32_768, thinking: "on" },
      { id: "cc-think", label: "Think", provider: "command-code", modelId: "deepseek/deepseek-v4.1-flash", contextWindowTokens: 128_000, thinking: "high" },
    ] } });
    assert.deepEqual(inspectModelPresets(parsed.models, { COMMAND_CODE_API_KEY: "k" })?.presets.map((p) => p.credential), ["missing", "present"]);

    const requests: { thinking?: unknown; reasoning_effort?: unknown; messages: { role: string; reasoning_content?: string }[] }[] = [];
    const resolved = resolveAssistantModel(createDemoModel, { COMMAND_CODE_API_KEY: "k" }, { models: parsed.models!, fetch: async (_u, init) => {
      requests.push(JSON.parse(String(init?.body)));
      if (requests.length === 1) return sse({ role: "assistant", reasoning_content: "think first", tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "dbl", arguments: '{"v":5}' } }] }, "tool_calls");
      return sse({ role: "assistant", reasoning_content: "done", content: "10" });
    } });
    const rt = new DefaultAgentRuntime({
      store: new InMemoryAgentStore(),
      catalog: new InMemoryAgentCatalog([{ id: "t", version: "1", instructions: "i", model: resolved.modelAlias, tools: ["dbl"], limits: { maxSteps: 3, totalTimeoutMs: 5_000, stepTimeoutMs: 2_000 } }]),
      loop: new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ [resolved.modelAlias]: resolved.model }), tools: new ToolRegistry([{ metadata: { name: "dbl", version: "1", risk: "read", timeoutMs: 1_000, idempotent: true }, tool: tool({ inputSchema: z.object({ v: z.number() }), execute: ({ v }) => ({ v: v * 2 }) }) }]) }),
    });
    assert.equal((await (await rt.run({ agentId: "t", threadId: "t", messages: [{ id: "u", role: "user", parts: [{ type: "text", text: "5" }] }] })).result).text, "10");
    assert.deepEqual(requests[0]?.thinking, { type: "enabled" });
    assert.equal(requests[1]?.messages.find((m) => m.role === "assistant")?.reasoning_content, "think first");
    await streamText({ model: resolved.backgroundModel, prompt: "sum", maxRetries: 0 }).text;
    assert.deepEqual(requests[2]?.thinking, { type: "disabled" });

    // Exact provider+model window matching & tiny window rejection
    assert.equal(resolveModelContextWindow({ provider: "other", modelId: "same" }, { RUNLOOM_MODEL: "command-code", COMMAND_CODE_MODEL_ID: "same", COMMAND_CODE_CONTEXT_WINDOW_TOKENS: "1000000" }).source, "unverified_fallback");
    const smallBudget = effectiveContextBudget(defaultContextBudget(), { provider: "p", modelId: "m", contextWindowTokens: 32_768, source: "configuration" });
    assert.equal(availableInputTokens(smallBudget), 26_624);
    assert.equal(validateContextBudgetConfig(smallBudget).ok, true);
    assert.throws(() => effectiveContextBudget({ ...defaultContextBudget(), contextWindowTokens: 96_000, inputBudgetTokens: 50_000, safetyMarginTokens: 1_024 }, { provider: "p", modelId: "m", contextWindowTokens: 4_096, source: "configuration" }), /窗口不足/);
  });

  it("counts exact model-visible tool descriptions/schemas and clamps daily presets at runtime", async () => {
    const selected = tool({ description: "detailed ".repeat(600), inputSchema: z.object({ path: z.string().describe("desc") }), execute: () => "x" });
    const reg = new ToolRegistry(["selected", "hidden"].map((name) => ({ metadata: { name, version: "1", risk: "read", timeoutMs: 1_000, idempotent: true }, tool: selected })));
    const tools = await modelToolContext(reg.definitions(["selected"]));
    assert.deepEqual(tools, [{ name: "selected", description: selected.description, inputSchema: await asSchema(selected.inputSchema).jsonSchema }]);
    const budget32k = effectiveContextBudget(DEFAULT_CONTEXT_BUDGET_CONFIG, { provider: "p", modelId: "m", contextWindowTokens: 32_768, source: "configuration" });
    assert.equal(estimateContextBudget({ messages: [{ id: "u", role: "user", parts: [{ type: "text", text: "x".repeat(52_000) }] }], tools }, budget32k).exceeds, true);
    assert.equal(estimateSerializedTokens(tools) > 2_000, true);

    const root = await makeDir(); const cfg = join(root, "config.json");
    await writeFile(cfg, JSON.stringify({ version: 2, modules: {}, contextCompaction: { ...defaultContextBudget(), contextWindowTokens: 1_000_000 } }));
    const app = await createRuntimeApp({ directory: join(root, "t"), assistant: { dataDirectory: join(root, "data"), threadId: "c", configPath: cfg }, modelAlias: "m", model: new MockLanguageModelV3({ provider: "openai-compatible.chat", modelId: "fx" }), env: { RUNLOOM_MODEL: "command-code", COMMAND_CODE_MODEL_ID: "fx", COMMAND_CODE_CONTEXT_WINDOW_TOKENS: "128000" }, cwd: root, output: new PassThrough() });
    try {
      const diag = await app.getContextDiagnostics();
      assert.ok(diag.ok);
      assert.equal(diag.value.budget.inputBudgetTokens, 91_136);
      assert.equal(diag.value.modelCapacity?.source, "environment");
    } finally { app.dispose(); }
  });

  it("validates backgroundPreset and supportsVision and routes backgroundModel with thinking disabled", async () => {
    const basePresets = [
      { id: "main-vision", provider: "command-code" as const, modelId: "deepseek/pro", contextWindowTokens: 128_000, thinking: "high" as const, supportsVision: true },
      { id: "bg-fast", provider: "deepseek" as const, modelId: "deepseek-chat", contextWindowTokens: 64_000, thinking: "on" as const, supportsVision: false },
    ];

    const parsedValid = parseTuiModuleConfig({ version: 2, modules: {}, models: { activePreset: "main-vision", backgroundPreset: "bg-fast", presets: basePresets } });
    assert.equal(findBackgroundModelPreset(parsedValid.models)?.id, "bg-fast");
    assert.equal(parsedValid.models?.presets[0]?.supportsVision, true);
    assert.equal(parsedValid.models?.presets[1]?.supportsVision, false);

    const parsedNull = parseTuiModuleConfig({ version: 2, modules: {}, models: { activePreset: "main-vision", backgroundPreset: null, presets: basePresets } });
    assert.equal(findBackgroundModelPreset(parsedNull.models), undefined);

    const parsedOmitted = parseTuiModuleConfig({ version: 2, modules: {}, models: { activePreset: "plain", presets: [{ id: "plain", provider: "deepseek", modelId: "deepseek-chat", contextWindowTokens: 32_000 }] } });
    assert.equal(findBackgroundModelPreset(parsedOmitted.models), undefined);
    assert.equal(parsedOmitted.models?.presets[0]?.supportsVision, undefined);

    // Negative cases: unknown backgroundPreset & invalid supportsVision type
    assert.throws(() => parseTuiModuleConfig({ version: 2, modules: {}, models: { activePreset: "main-vision", backgroundPreset: "does-not-exist", presets: basePresets } }), /Invalid TUI config schema/);
    assert.throws(() => findBackgroundModelPreset({ activePreset: "main-vision", backgroundPreset: "does-not-exist", presets: basePresets }), /Background model preset not found: does-not-exist/);
    assert.throws(() => parseTuiModuleConfig({ version: 2, modules: {}, models: { activePreset: "main-vision", presets: [{ ...basePresets[0]!, supportsVision: "yes" }] } }), /Invalid TUI config schema/);
    assert.throws(() => parseTuiModuleConfig({ version: 2, modules: {}, models: { activePreset: "main-vision", presets: [{ ...basePresets[0]!, supportsVision: 1 }] } }), /Invalid TUI config schema/);

    // Fail closed when backgroundPreset provider key is missing (and in mock mode with unknown backgroundPreset)
    assert.throws(() => resolveAssistantModel(createDemoModel, { COMMAND_CODE_API_KEY: "cc-k" }, { models: parsedValid.models! }), /DEEPSEEK_API_KEY is required for background model preset bg-fast \(deepseek\)/);
    assert.throws(() => resolveAssistantModel(createDemoModel, { RUNLOOM_MODEL: "mock" }, { models: { activePreset: "main-vision", backgroundPreset: "missing", presets: basePresets } }), /Background model preset not found: missing/);

    // Routes main model to activePreset (thinking enabled) and backgroundModel to bg-fast (thinking disabled)
    const calls: Array<{ url: string; auth: string | null; model: string; thinking: unknown }> = [];
    const routed = resolveAssistantModel(
      createDemoModel,
      { COMMAND_CODE_API_KEY: "cc-key", DEEPSEEK_API_KEY: "ds-key", DEEPSEEK_BASE_URL: "https://bg.test/v1" },
      {
        models: parsedValid.models!,
        fetch: async (u, init) => {
          const body = JSON.parse(String(init?.body)) as { model: string; thinking?: unknown };
          const headers = new Headers(init?.headers);
          calls.push({ url: String(u), auth: headers.get("authorization"), model: body.model, thinking: body.thinking });
          return sse({ role: "assistant", content: "ok" });
        },
      },
    );
    assert.notEqual(routed.model, routed.backgroundModel);
    await streamText({ model: routed.model, prompt: "hi", maxRetries: 0 }).text;
    await streamText({ model: routed.backgroundModel, prompt: "compact", maxRetries: 0 }).text;
    assert.deepEqual(calls, [
      { url: "https://api.commandcode.ai/provider/v1/chat/completions", auth: "Bearer cc-key", model: "deepseek/pro", thinking: { type: "enabled" } },
      { url: "https://bg.test/v1/chat/completions", auth: "Bearer ds-key", model: "deepseek-chat", thinking: { type: "disabled" } },
    ]);

    // When activePreset has thinking: off AND backgroundPreset is set, models stay distinct
    const offMain = parseTuiModuleConfig({ version: 2, modules: {}, models: { activePreset: "main-off", backgroundPreset: "bg-fast", presets: [
      { id: "main-off", provider: "command-code", modelId: "deepseek/main", contextWindowTokens: 128_000, thinking: "off" },
      basePresets[1]!,
    ] } });
    const offCalls: string[] = [];
    const routedOff = resolveAssistantModel(createDemoModel, { COMMAND_CODE_API_KEY: "cc-key", DEEPSEEK_API_KEY: "ds-key" }, {
      models: offMain.models!,
      fetch: async (_u, init) => {
        offCalls.push(JSON.parse(String(init?.body)).model);
        return sse({ role: "assistant", content: "ok" });
      },
    });
    assert.notEqual(routedOff.model, routedOff.backgroundModel);
    await streamText({ model: routedOff.model, prompt: "main", maxRetries: 0 }).text;
    await streamText({ model: routedOff.backgroundModel, prompt: "bg", maxRetries: 0 }).text;
    assert.deepEqual(offCalls, ["deepseek/main", "deepseek-chat"]);
  });
});

describe("model call log, usage ledger & no-progress guard", () => {
  it("hashes segments without content, retains 30 days, survives corrupt suffix & symlink write failure", async () => {
    const input = { tools: [{ name: "f" }], prompt: [{ role: "system", content: "fixed" }, { role: "user", content: "私密原话" }] };
    const segs = modelInputSegments(input);
    assert.equal(segs[2]?.hash, hashCanonicalJson(input.prompt[1]!));
    assert.doesNotMatch(JSON.stringify(segs), /私密|fixed/);

    const dir = await makeDir();
    await writeFile(join(dir, "model-calls-2026-09-21.jsonl"), "old\n");
    await writeFile(join(dir, "model-calls-2026-09-22.jsonl"), "kept\n");
    const log = new ModelCallLog(dir, () => at);
    await log.start(callRec("1"), segs);
    await log.finish({ id: "1", status: "returned", usage: { inputTokens: 10, outputTokens: 2 }, durationMs: 25 });
    const names = await readdir(dir);
    assert.equal(names.includes("model-calls-2026-09-21.jsonl"), false);
    assert.equal(names.includes("model-calls-2026-09-22.jsonl"), true);

    const sDir = await makeDir(); const tgt = join(sDir, "sentinel"); await writeFile(tgt, "untouched");
    await symlink(tgt, join(sDir, "model-calls-2026-10-21.jsonl"));
    const sLog = new ModelCallLog(sDir, () => at);
    let dispatches = 0;
    const obs = observeModelUsage(new MockLanguageModelV3({ doGenerate: async () => { dispatches++; return genRes("secret"); } }), { records: new ExecutionRecordStore(sDir), threadId: "t", enabled: () => true, scope: () => ({ purpose: "chat" }), callLog: sLog });
    await generateText({ model: obs, prompt: "secret", maxRetries: 0 });
    assert.equal(sLog.writeFailures, 2);
    assert.equal(dispatches, 1);
    assert.equal(await readFile(tgt, "utf8"), "untouched");
  });

  it("validates pricing, persists cache tokens, tracks retries, and protects pending retention", async () => {
    const done: ModelCallRecord = { ...callRec("1"), status: "returned", finishedAt: at.toISOString(), usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 10 }, price };
    assert.equal(estimatedModelCost(done), 0.000236);
    assert.equal(estimatedModelCost({ ...done, usage: { inputTokens: 100, outputTokens: 20 } }), undefined);
    assert.equal(estimatedModelCost({ ...done, usage: { ...done.usage, cacheReadTokens: 101 } }), undefined);
    assert.equal(validModelPrice({ ...price, currency: "￥" }), false);
    assert.equal(validModelCall({ ...done, prompt: "secret" }), false);

    const dir = await makeDir();
    const cfg = join(dir, "config.json");
    await writeFile(cfg, JSON.stringify({ version: 2, modules: {}, modelPricing: [price, price] }));
    await assert.rejects(readTuiModuleConfig(cfg), /schema/);

    const records = new ExecutionRecordStore(dir);
    await writeFile(join(dir, "execution-records.json"), JSON.stringify({ version: 1, runs: [], modelUsage: { calls: [callRec("p"), ...Array.from({ length: 127 }, (_, i) => ({ ...callRec(`o-${i}`), status: "returned" as const, finishedAt: at.toISOString() }))], droppedCount: 0 } }));
    await records.startModelCall(callRec("new"));
    const page = await records.listModelUsage("thread");
    assert.equal(page.calls.length, 128);
    assert.equal(page.droppedCount, 1);
    assert.ok(page.calls.find((c) => c.id === "p"));

    const rDir = await makeDir(); const rRec = new ExecutionRecordStore(rDir);
    let dispatched = 0;
    const obs = observeModelUsage(new MockLanguageModelV3({ doGenerate: async () => {
      if (++dispatched === 1) throw new APICallError({ message: "503", url: "https://x.invalid", requestBodyValues: {}, statusCode: 503, isRetryable: true });
      return genRes("ok");
    } }), { records: rRec, threadId: "t", enabled: () => true, scope: () => ({ purpose: "query_rewrite" }), prices: [price] });
    await generateText({ model: obs, prompt: "r", maxRetries: 1 });
    assert.equal(dispatched, 2);
    assert.deepEqual((await rRec.listModelUsage("t")).calls.map((c) => c.status), ["returned", "failed"]);
  });

  it("warns on repeated ABAB reads, stops on third cycle, keeps feedback system-only, and breaks on denial/steering", async () => {
    const runCycle = async (denyAt?: number) => {
      const names = ["web_fetch", "read_file", "web_fetch", "read_file", "web_fetch", "read_file"];
      let step = 0; let execs = 0; let approvals = 0; const prompts: unknown[] = []; const events: AgentEvent[] = [];
      const model = new MockLanguageModelV3({ doStream: async (req) => {
        prompts.push(req.prompt);
        const idx = step++;
        if (idx >= names.length) return { stream: simulateReadableStream({ chunks: [{ type: "stream-start" as const, warnings: [] }, { type: "text-start" as const, id: "t" }, { type: "text-delta" as const, id: "t", delta: "done" }, { type: "text-end" as const, id: "t" }, { type: "finish" as const, finishReason: { unified: "stop" as const, raw: undefined }, usage }] }) };
        return { stream: simulateReadableStream({ chunks: [{ type: "stream-start" as const, warnings: [] }, { type: "tool-call" as const, toolCallId: `g-${idx}`, toolName: names[idx]!, input: "{}" }, { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: undefined }, usage }] }) };
      } });
      const tools = new ToolRegistry(["web_fetch", "read_file"].map((name) => ({
        metadata: { name, version: "1", risk: "read", idempotent: true, timeoutMs: 1_000 },
        tool: tool({ inputSchema: z.object({}), execute: () => ({ ok: true, value: name === "web_fetch" ? { text: name, fetchedAt: `t-${++execs}` } : { text: name } }) }),
      })));
      const loop = new AiSdkAgentLoop({ models: new InMemoryModelRegistry({ test: model }), tools });
      const p = loop.execute({
        afterToolCall: createNoProgressGuard((n) => tools.metadata(n)),
        definition: { id: "t", version: "1", instructions: "i", model: "test", tools: ["web_fetch", "read_file"], limits: { maxSteps: 8, totalTimeoutMs: 5_000, stepTimeoutMs: 2_000 } },
        messages: [{ id: "u", role: "user", parts: [{ type: "text", text: "go" }] } as UIMessage],
        signal: new AbortController().signal, generateId: () => `m-${step}`,
        ...(denyAt !== undefined ? { beforeToolExecute: () => ++approvals === denyAt ? { allow: false, reason: "no" } : { allow: true } } : {}),
        emit: async (type, data) => { events.push({ id: "e", type, data, runId: "r", threadId: "t", sequence: 1, occurredAt: at.toISOString() } as AgentEvent); },
      });
      return { p, prompts, events, execs: () => execs };
    };

    const tripped = await runCycle();
    await assert.rejects(tripped.p, (e: unknown) => e instanceof AgentError && e.data.code === "RUN_LIMIT_EXCEEDED");
    assert.match(JSON.stringify(tripped.prompts[4]), /NO_PROGRESS/);
    assert.doesNotMatch(JSON.stringify(tripped.events), /NO_PROGRESS/);
    const prompt4 = tripped.prompts[4] as { role: string; content: unknown }[];
    assert.equal(prompt4.every((m) => m.role === "system" || !JSON.stringify(m.content).includes("NO_PROGRESS")), true);

    const denied = await runCycle(4);
    assert.equal((await denied.p).text, "done");
    assert.doesNotMatch(JSON.stringify(denied.prompts), /NO_PROGRESS/);
  });
});
