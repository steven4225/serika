import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { streamText } from "ai";
import { AgentError } from "@serika/core";
import { createConfiguredModel, type ModelConnectionConfig } from "./create-configured-model.js";

const baseConfig = {
  adapter: "openai-compatible" as const,
  baseURL: " https://example.test/v1/ ",
  modelId: " demo-model ",
};

function sseResponse(): Response {
  const chunks = [
    { id: "chatcmpl-test", created: 0, model: "demo-model", choices: [{ delta: { role: "assistant", content: "hello" }, finish_reason: null }] },
    { id: "chatcmpl-test", choices: [{ delta: { content: " world" }, finish_reason: null }] },
    { id: "chatcmpl-test", choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } },
  ];
  const body = [...chunks.map((c) => `data: ${JSON.stringify(c)}`), "data: [DONE]", ""].join("\n\n");
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

describe("createConfiguredModel", () => {
  it("validates connection config without probing remote fetch at construction time", () => {
    for (const bad of [
      null,
      { ...baseConfig, adapter: "anthropic" },
      { ...baseConfig, adapter: 42 },
      { ...baseConfig, baseURL: "   " },
      { ...baseConfig, baseURL: "ftp://example.test/v1" },
      { ...baseConfig, baseURL: "not a URL" },
      { ...baseConfig, modelId: "   " },
      { ...baseConfig, modelId: 42 },
      { ...baseConfig, apiKey: 42 },
    ]) {
      assert.throws(
        () => createConfiguredModel(bad as ModelConnectionConfig),
        (e: unknown) => e instanceof AgentError && e.data.code === "INVALID_REQUEST" && e.data.phase === "runtime",
      );
    }
    let fetchCalls = 0;
    createConfiguredModel(baseConfig, { fetch: async () => { fetchCalls++; return sseResponse(); } });
    assert.equal(fetchCalls, 0);
  });

  it("streams OpenAI-compatible requests with usage and handles optional/blank API keys", async () => {
    let url: string | undefined;
    let init: RequestInit | undefined;
    const model = createConfiguredModel(
      { ...baseConfig, apiKey: " secret-key " },
      { fetch: async (u, i) => { url = String(u); init = i; return sseResponse(); } },
    );
    const result = streamText({ model, prompt: "hello", maxRetries: 0 });
    assert.equal(await result.text, "hello world");
    const usage = await result.usage;
    assert.deepEqual(
      { in: usage.inputTokens, out: usage.outputTokens, total: usage.totalTokens },
      { in: 3, out: 2, total: 5 },
    );
    assert.equal(url, "https://example.test/v1/chat/completions");
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    assert.equal(body.model, "demo-model");
    assert.equal(body.stream, true);
    assert.deepEqual(body.stream_options, { include_usage: true });
    assert.equal(new Headers(init?.headers).get("authorization"), "Bearer secret-key");

    for (const cfg of [baseConfig, { ...baseConfig, apiKey: "   " }]) {
      let seenInit: RequestInit | undefined;
      const noAuth = createConfiguredModel(cfg, { fetch: async (_u, i) => { seenInit = i; return sseResponse(); } });
      await streamText({ model: noAuth, prompt: "hello", maxRetries: 0 }).text;
      assert.equal(new Headers(seenInit?.headers).get("authorization"), null);
    }
  });
});
