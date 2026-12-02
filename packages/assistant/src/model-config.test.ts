import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { streamText, tool } from "ai";
import { z } from "zod";
import { DefaultAgentRuntime, InMemoryAgentCatalog, InMemoryAgentStore } from "@serika/core";
import { AiSdkAgentLoop, InMemoryModelRegistry, ToolRegistry } from "@serika/ai-sdk-adapter";
import { configureCliModel, inspectCliModelConfig, inspectModelPresets, resolveAssistantModel, resolveModelContextWindow } from "./model-config.js";
import { availableInputTokens, defaultContextBudget, effectiveContextBudget } from "./context-budget.js";
import { parseTuiModuleConfig } from "./tui-module-config.js";
import { createDemoModel } from "./demo-model.js";
import { createScheduledDemoModel } from "./task-worker-entry.js";

function response(delta: object, finishReason = "stop"): Response {
  const chunks = [
    { id: "chat-test", choices: [{ index: 0, delta, finish_reason: null }] },
    { id: "chat-test", choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
  ];
  return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}

describe("CLI model configuration", () => {
  it("retains each entry's own mock and never silently falls back for invalid configuration", () => {
    for (const factory of [createDemoModel, createScheduledDemoModel]) {
      const mock = factory();
      assert.deepEqual(configureCliModel(() => mock, {}), { modelAlias: "mock/default", model: mock });
    }
    assert.throws(() => configureCliModel(createDemoModel, { RUNLOOM_MODEL: "unknown" }), /Unsupported RUNLOOM_MODEL/);
    for (const mode of ["deepseek", "minimax-m3", "command-code"]) {
      assert.throws(() => configureCliModel(createDemoModel, {
        RUNLOOM_MODEL: mode, DEEPSEEK_API_KEY: " ", MINIMAX_API_KEY: " ", COMMAND_CODE_API_KEY: " ",
      }), new RegExp(`${mode === "command-code" ? "COMMAND_CODE" : mode === "deepseek" ? "DEEPSEEK" : "MINIMAX"}_API_KEY is required`));
    }
    assert.throws(() => configureCliModel(createDemoModel, {
      RUNLOOM_MODEL: "deepseek", MINIMAX_API_KEY: "must-not-use-this-key",
    }), /DEEPSEEK_API_KEY is required/);
    assert.throws(() => configureCliModel(createDemoModel, {
      RUNLOOM_MODEL: "command-code", DEEPSEEK_API_KEY: "must-not-use-this-key",
    }), /COMMAND_CODE_API_KEY is required/);
  });

  it("reports Command Code configuration in static preflight without a provider call", () => {
    assert.deepEqual(inspectCliModelConfig({ RUNLOOM_MODEL: "command-code", COMMAND_CODE_API_KEY: "test-key" }), {
      alias: "command-code/default", modelId: "deepseek/deepseek-v4.1-flash", credential: "present",
    });
    assert.deepEqual(inspectCliModelConfig({ RUNLOOM_MODEL: "command-code", COMMAND_CODE_API_KEY: "test-key", COMMAND_CODE_MODEL_ID: "custom-model" }), {
      alias: "command-code/default", modelId: "custom-model", credential: "present",
    });
    assert.equal(inspectCliModelConfig({ RUNLOOM_MODEL: "command-code", DEEPSEEK_API_KEY: "other-provider" }).credential, "missing");
  });

  it("preserves MiniMax defaults and supports provider-specific endpoint/model overrides", async () => {
    for (const sample of [
      { env: { RUNLOOM_MODEL: "minimax-m3", MINIMAX_API_KEY: "test-key" },
        url: "https://api.minimax.io/v1/chat/completions", modelId: "MiniMax-M3", alias: "minimax/m3", thinking: undefined },
      { env: { RUNLOOM_MODEL: "minimax-m3", MINIMAX_API_KEY: "test-key", MINIMAX_BASE_URL: "https://minimax.test/v1", MINIMAX_MODEL_ID: "custom-mini" },
        url: "https://minimax.test/v1/chat/completions", modelId: "custom-mini", alias: "minimax/m3", thinking: undefined },
      { env: { RUNLOOM_MODEL: "deepseek", DEEPSEEK_API_KEY: "test-key", DEEPSEEK_BASE_URL: "https://deepseek.test/v1", DEEPSEEK_MODEL_ID: "deepseek-v4-pro" },
        url: "https://deepseek.test/v1/chat/completions", modelId: "deepseek-v4-pro", alias: "deepseek/default", thinking: { type: "disabled" } },
      { env: { RUNLOOM_MODEL: "command-code", COMMAND_CODE_API_KEY: "test-key" },
        url: "https://api.commandcode.ai/provider/v1/chat/completions", modelId: "deepseek/deepseek-v4.1-flash", alias: "command-code/default", thinking: { type: "disabled" } },
      { env: { RUNLOOM_MODEL: "command-code", COMMAND_CODE_API_KEY: "test-key", COMMAND_CODE_BASE_URL: "https://command-code.test/v1", COMMAND_CODE_MODEL_ID: "deepseek/deepseek-v4.1-flash-fast" },
        url: "https://command-code.test/v1/chat/completions", modelId: "deepseek/deepseek-v4.1-flash-fast", alias: "command-code/default", thinking: { type: "disabled" } },
      { env: { RUNLOOM_MODEL: "command-code", COMMAND_CODE_API_KEY: "test-key", COMMAND_CODE_MODEL_ID: "custom-model" },
        url: "https://api.commandcode.ai/provider/v1/chat/completions", modelId: "custom-model", alias: "command-code/default", thinking: { type: "disabled" } },
    ]) {
      let calls = 0;
      const configured = configureCliModel(createDemoModel, sample.env, {
        fetch: async (url, init) => {
          calls += 1;
          assert.equal(String(url), sample.url);
          const body = JSON.parse(String(init?.body));
          assert.equal(body.model, sample.modelId);
          assert.deepEqual(body.thinking, sample.thinking);
          assert.equal(body.reasoning_effort, sample.env.RUNLOOM_MODEL === "command-code" && sample.modelId.startsWith("deepseek/") ? "off" : undefined);
          assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test-key");
          return response({ role: "assistant", content: "hello" });
        },
      });
      assert.equal(configured.modelAlias, sample.alias);
      assert.equal(calls, 0);
      assert.equal(await streamText({ model: configured.model, prompt: "hello", maxRetries: 0 }).text, "hello");
      assert.equal(calls, 1);
    }
  });

  for (const mode of ["deepseek", "command-code"] as const) {
  it(`runs a streamed ${mode} tool call and sends its result through the existing Run loop`, async () => {
    const requests: { messages: { role: string; tool_call_id?: string; content: string }[] }[] = [];
    const { modelAlias, model } = configureCliModel(createDemoModel, {
      RUNLOOM_MODEL: mode, DEEPSEEK_API_KEY: " test-deepseek-key ", COMMAND_CODE_API_KEY: " test-command-key ", MINIMAX_API_KEY: "wrong-key",
    }, {
      fetch: async (url, init) => {
        assert.equal(String(url), mode === "deepseek" ? "https://api.deepseek.com/chat/completions" : "https://api.commandcode.ai/provider/v1/chat/completions");
        assert.equal(new Headers(init?.headers).get("authorization"), mode === "deepseek" ? "Bearer test-deepseek-key" : "Bearer test-command-key");
        const body = JSON.parse(String(init?.body));
        requests.push(body);
        assert.equal(body.model, mode === "deepseek" ? "deepseek-flash" : "deepseek/deepseek-v4.1-flash");
        assert.equal(body.stream, true);
        assert.deepEqual(body.thinking, { type: "disabled" });
        assert.equal(body.reasoning_effort, mode === "command-code" ? "off" : undefined);
        assert.deepEqual(body.stream_options, { include_usage: true });
        return requests.length === 1
          ? response({ role: "assistant", tool_calls: [{ index: 0, id: "call-double", type: "function",
              function: { name: "double", arguments: '{"value":2}' } }] }, "tool_calls")
          : response({ role: "assistant", content: "4" });
      },
    });
    let executions = 0;
    let confirmations = 0;
    const store = new InMemoryAgentStore();
    const runtime = new DefaultAgentRuntime({
      store,
      catalog: new InMemoryAgentCatalog([{
        id: "protocol-test", version: "1", instructions: "Use double", model: modelAlias, tools: ["double"],
        limits: { maxSteps: 3, totalTimeoutMs: 5_000, stepTimeoutMs: 2_000 },
      }]),
      beforeToolExecute: () => { confirmations += 1; return { allow: true }; },
      loop: new AiSdkAgentLoop({
        models: new InMemoryModelRegistry({ [modelAlias]: model }),
        tools: new ToolRegistry([{
          metadata: { name: "double", version: "1", risk: "read", timeoutMs: 1_000, idempotent: true },
          tool: tool({
            inputSchema: z.object({ value: z.number() }),
            execute: ({ value }) => { executions += 1; return { value: value * 2 }; },
          }),
        }]),
      }),
    });
    const handle = await runtime.run({
      agentId: "protocol-test", threadId: "deepseek-test",
      messages: [{ id: "user-1", role: "user", parts: [{ type: "text", text: "Double 2" }] }],
    });
    assert.equal((await handle.result).status, "completed");
    assert.equal(requests.length, 2);
    assert.equal(executions, 1);
    assert.equal(confirmations, 1);
    const resultMessage = requests[1]!.messages.find((message) => message.role === "tool");
    assert.ok(resultMessage);
    assert.equal(resultMessage.tool_call_id, "call-double");
    assert.deepEqual(JSON.parse(resultMessage.content), { value: 4 });
    const transcript = await store.getMessages("deepseek-test");
    assert.ok(transcript.some((message) => message.parts.some((part) => part.type === "text" && part.text === "4")));
  });
  }

  it("resolves named thinking presets, replays reasoning_content across tool steps, keeps background non-thinking, and scales 32K vs large windows", async () => {
    assert.throws(() => parseTuiModuleConfig({
      version: 2, modules: {},
      models: { activePreset: "leak", presets: [{ id: "leak", provider: "deepseek", modelId: "deepseek-chat", contextWindowTokens: 128_000, apiKey: "sk-secret" }] },
    }), /Invalid TUI config schema/);
    assert.throws(() => parseTuiModuleConfig({
      version: 2, modules: {},
      models: { activePreset: "missing", presets: [{ id: "fast", provider: "deepseek", modelId: "deepseek-chat", contextWindowTokens: 128_000 }] },
    }), /Invalid TUI config schema/);

    const parsed = parseTuiModuleConfig({
      version: 2,
      modules: {},
      models: {
        activePreset: "cc-think",
        presets: [
          { id: "ds-32k", label: "DeepSeek 32K", provider: "deepseek", modelId: "deepseek-chat", contextWindowTokens: 32_768, thinking: "on" },
          { id: "cc-think", label: "DeepSeek 深度思考", provider: "command-code", modelId: "deepseek/deepseek-v4.1-flash", contextWindowTokens: 128_000, thinking: "high" },
        ],
      },
    });
    const inspected = inspectModelPresets(parsed.models, { COMMAND_CODE_API_KEY: "test-cc-key" });
    assert.deepEqual(inspected?.presets.map(item => [item.id, item.label, item.credential, item.thinking]), [
      ["ds-32k", "DeepSeek 32K", "missing", "on"],
      ["cc-think", "DeepSeek 深度思考", "present", "high"],
    ]);

    const requests: { thinking?: unknown; reasoning_effort?: unknown; messages: { role: string; reasoning_content?: string; content: unknown }[] }[] = [];
    const resolved = resolveAssistantModel(createDemoModel, { COMMAND_CODE_API_KEY: "test-cc-key" }, {
      models: parsed.models!,
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body));
        requests.push(body);
        if (requests.length === 1) {
          return response({
            role: "assistant",
            reasoning_content: "need to double 5 first",
            tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "double", arguments: '{"value":5}' } }],
          }, "tool_calls");
        }
        return response({ role: "assistant", reasoning_content: "got 10", content: "10" });
      },
    });
    assert.equal(resolved.modelAlias, "command-code/cc-think");
    assert.equal(resolved.thinking, "high");

    const store = new InMemoryAgentStore();
    const runtime = new DefaultAgentRuntime({
      store,
      catalog: new InMemoryAgentCatalog([{
        id: "think-test", version: "1", instructions: "Use double", model: resolved.modelAlias, tools: ["double"],
        limits: { maxSteps: 3, totalTimeoutMs: 5_000, stepTimeoutMs: 2_000 },
      }]),
      loop: new AiSdkAgentLoop({
        models: new InMemoryModelRegistry({ [resolved.modelAlias]: resolved.model }),
        tools: new ToolRegistry([{
          metadata: { name: "double", version: "1", risk: "read", timeoutMs: 1_000, idempotent: true },
          tool: tool({ inputSchema: z.object({ value: z.number() }), execute: ({ value }) => ({ value: value * 2 }) }),
        }]),
      }),
    });
    const handle = await runtime.run({
      agentId: "think-test", threadId: "think-thread",
      messages: [{ id: "u1", role: "user", parts: [{ type: "text", text: "Double 5" }] }],
    });
    const runResult = await handle.result;
    assert.equal(runResult.status, "completed");
    assert.equal(runResult.text, "10");
    assert.deepEqual(requests[0]!.thinking, { type: "enabled" });
    assert.equal(requests[0]!.reasoning_effort, "high");
    const step1Assistant = requests[1]!.messages.find(message => message.role === "assistant");
    assert.equal(step1Assistant?.reasoning_content, "need to double 5 first");

    await streamText({ model: resolved.backgroundModel, prompt: "summarize", maxRetries: 0 }).text;
    assert.deepEqual(requests[2]!.thinking, { type: "disabled" });
    assert.equal(requests[2]!.reasoning_effort, "off");

    const smallPreset = parsed.models!.presets[0]!;
    const smallModel = resolveAssistantModel(createDemoModel, { DEEPSEEK_API_KEY: "test-ds-key" }, {
      models: { activePreset: "ds-32k", presets: parsed.models!.presets },
    });
    const smallBudget = effectiveContextBudget(defaultContextBudget(), resolveModelContextWindow(smallModel.model, {}, { activePreset: smallPreset }));
    const largeBudget = effectiveContextBudget(defaultContextBudget(), resolveModelContextWindow(resolved.model, {}, { activePreset: resolved.activePreset }));
    assert.equal(smallBudget.contextWindowTokens, 32_768);
    assert.equal(availableInputTokens(smallBudget), 26_624);
    assert.equal(largeBudget.contextWindowTokens, 128_000);
    assert.equal(availableInputTokens(largeBudget), 91_136);
  });
});
