import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { simulateReadableStream, streamText } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { createRuntimeApp } from "./app.js";
import { createAssistantController } from "./assistant-controller.js";
import { createDemoModel } from "./demo-model.js";
import { resolveAssistantModel } from "./model-config.js";
import { resolveTuiModuleConfig, parseTuiModuleConfig, readTuiModuleConfig } from "./tui-module-config.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true }))); });
const makeDir = async (prefix = "serika-tmc-") => {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
};

const VALID_PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]).toString("base64");
const VALID_TXT = Buffer.from("notes body", "utf8").toString("base64");
const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined }, outputTokens: { total: 1, text: 1, reasoning: undefined } };
const textModel = (label: string) => new MockLanguageModelV3({
  doStream: async () => ({
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start" as const, warnings: [] },
        { type: "text-start" as const, id: "t" },
        { type: "text-delta" as const, id: "t", delta: label },
        { type: "text-end" as const, id: "t" },
        { type: "finish" as const, finishReason: { unified: "stop" as const, raw: undefined }, usage },
      ],
    }),
  }),
});
const sse = (content: string) => new Response(
  [
    { id: "c", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] },
    { id: "c", choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } },
  ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n",
  { headers: { "content-type": "text/event-stream" } },
);

describe("tui module config model routing & vision attachment gate", () => {
  it("parses backgroundPreset from disk, routes backgroundModel with thinking off, and fails closed without its API key", async () => {
    const root = await makeDir();
    const cfgPath = join(root, "config.json");
    await writeFile(cfgPath, JSON.stringify({
      version: 2,
      modules: {},
      models: {
        activePreset: "main-think",
        backgroundPreset: "bg-ds",
        presets: [
          { id: "main-think", provider: "command-code", modelId: "deepseek/pro", contextWindowTokens: 128_000, thinking: "medium", supportsVision: true },
          { id: "bg-ds", provider: "deepseek", modelId: "deepseek-chat", contextWindowTokens: 32_768, thinking: "high", supportsVision: false },
        ],
      },
    }));

    const cfg = await readTuiModuleConfig(cfgPath);
    assert.throws(
      () => resolveAssistantModel(createDemoModel, { COMMAND_CODE_API_KEY: "cc-only" }, { models: cfg.models! }),
      /DEEPSEEK_API_KEY is required for background model preset bg-ds \(deepseek\)/,
    );

    const seen: Array<{ model: string; thinking: unknown }> = [];
    const resolved = resolveAssistantModel(
      createDemoModel,
      { COMMAND_CODE_API_KEY: "cc-k", DEEPSEEK_API_KEY: "ds-k" },
      {
        models: cfg.models!,
        fetch: async (_u, init) => {
          const body = JSON.parse(String(init?.body)) as { model: string; thinking?: unknown };
          seen.push({ model: body.model, thinking: body.thinking });
          return sse("ok");
        },
      },
    );
    await streamText({ model: resolved.backgroundModel, prompt: "summarize", maxRetries: 0 }).text;
    assert.deepEqual(seen, [{ model: "deepseek-chat", thinking: { type: "disabled" } }]);

    // Rejects unknown backgroundPreset on read as well
    await writeFile(cfgPath, JSON.stringify({
      version: 2,
      modules: {},
      models: {
        activePreset: "a",
        backgroundPreset: "ghost",
        presets: [{ id: "a", provider: "deepseek", modelId: "deepseek-chat", contextWindowTokens: 32_768 }],
      },
    }));
    await assert.rejects(readTuiModuleConfig(cfgPath), /Invalid TUI config schema/);

    // Null backgroundPreset keeps existing behavior (same model ref when thinking is off)
    const nullBg = parseTuiModuleConfig({
      version: 2,
      modules: {},
      models: {
        activePreset: "a",
        backgroundPreset: null,
        presets: [{ id: "a", provider: "deepseek", modelId: "deepseek-chat", contextWindowTokens: 32_768, thinking: "off" }],
      },
    });
    const same = resolveAssistantModel(createDemoModel, { DEEPSEEK_API_KEY: "ds-k" }, { models: nullBg.models! });
    assert.equal(same.model, same.backgroundModel);
  });

  it("skips backgroundPreset credential resolution when includeBackground is false while keeping default and true fail-closed", async () => {
    const models = {
      activePreset: "main-think",
      backgroundPreset: "bg-ds",
      presets: [
        { id: "main-think", provider: "command-code" as const, modelId: "deepseek/pro", contextWindowTokens: 128_000, thinking: "medium" as const },
        { id: "bg-ds", provider: "deepseek" as const, modelId: "deepseek-chat", contextWindowTokens: 32_768 },
      ],
    };

    // Default (omitted) and explicit true must fail closed when background provider key is missing.
    assert.throws(
      () => resolveAssistantModel(createDemoModel, { COMMAND_CODE_API_KEY: "cc-only" }, { models }),
      /DEEPSEEK_API_KEY is required for background model preset bg-ds \(deepseek\)/,
    );
    assert.throws(
      () => resolveAssistantModel(createDemoModel, { COMMAND_CODE_API_KEY: "cc-only" }, { models, includeBackground: true }),
      /DEEPSEEK_API_KEY is required for background model preset bg-ds \(deepseek\)/,
    );

    // includeBackground: false succeeds without DEEPSEEK_API_KEY and only builds the active model.
    const seen: string[] = [];
    const workerModel = resolveAssistantModel(
      createDemoModel,
      { COMMAND_CODE_API_KEY: "cc-only" },
      {
        models,
        disableThinking: true,
        includeBackground: false,
        fetch: async (_u, init) => {
          const body = JSON.parse(String(init?.body)) as { model: string };
          seen.push(body.model);
          return sse("worker-ok");
        },
      },
    );
    assert.equal(workerModel.modelAlias, "command-code/main-think");
    assert.equal(workerModel.modelId, "deepseek/pro");
    assert.equal(workerModel.model, workerModel.backgroundModel);
    await streamText({ model: workerModel.model, prompt: "run", maxRetries: 0 }).text;
    assert.deepEqual(seen, ["deepseek/pro"]);

    // Active provider key is still strictly required when includeBackground is false.
    assert.throws(
      () => resolveAssistantModel(createDemoModel, {}, { models, includeBackground: false }),
      /COMMAND_CODE_API_KEY is required for model preset main-think \(command-code\)/,
    );
  });

  it("rejects image attachments immediately when supportsVision is false while allowing text attachments and leaving state untouched", async () => {
    const root = await makeDir();
    const cfgPath = join(root, "config.json");
    await writeFile(cfgPath, JSON.stringify({
      version: 2,
      modules: {},
      models: {
        activePreset: "no-vision",
        presets: [
          { id: "no-vision", provider: "deepseek", modelId: "deepseek-chat", contextWindowTokens: 32_768, supportsVision: false },
        ],
      },
    }));
    let modelCalls = 0;
    const app = await createRuntimeApp({
      directory: join(root, "tr"),
      assistant: { dataDirectory: join(root, "data"), threadId: "vision-off", configPath: cfgPath },
      modelAlias: "deepseek/no-vision",
      model: new MockLanguageModelV3({
        doStream: async () => {
          modelCalls += 1;
          return textModel("text-ok").doStream({} as never);
        },
      }),
      output: new PassThrough(),
      cwd: root,
    });
    const controller = createAssistantController(app);
    try {
      await assert.rejects(
        () => controller.run("look at this", { attachments: [{ name: "shot.png", mediaType: "image/png", data: VALID_PNG }] }),
        /supportsVision: false/,
      );
      assert.deepEqual(controller.getSnapshot().state, { kind: "idle" });
      assert.equal(modelCalls, 0);
      assert.deepEqual(await controller.getHistory(), []);

      // Text attachment still succeeds under the same supportsVision: false preset
      const txtStarted = await controller.run("read note", { attachments: [{ name: "note.txt", mediaType: "text/plain", data: VALID_TXT }] });
      assert.equal(txtStarted.ok, true);
      while (controller.getSnapshot().state.kind !== "idle") {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert.equal(modelCalls, 1);
      assert.equal(controller.getSnapshot().lastPrimaryResult?.status, "completed");
    } finally {
      await controller.shutdown();
    }
  });

  it("allows image attachments when supportsVision is omitted or true", async () => {
    for (const supportsVision of [undefined, true] as const) {
      const root = await makeDir();
      const cfgPath = join(root, "config.json");
      await writeFile(cfgPath, JSON.stringify({
        version: 2,
        modules: {},
        models: {
          activePreset: "v",
          presets: [
            {
              id: "v",
              provider: "deepseek",
              modelId: "deepseek-chat",
              contextWindowTokens: 32_768,
              ...(supportsVision !== undefined ? { supportsVision } : {}),
            },
          ],
        },
      }));
      const app = await createRuntimeApp({
        directory: join(root, "tr"),
        assistant: { dataDirectory: join(root, "data"), threadId: `vision-${String(supportsVision)}`, configPath: cfgPath },
        modelAlias: "deepseek/v",
        model: textModel("ok"),
        output: new PassThrough(),
        cwd: root,
      });
      const controller = createAssistantController(app);
      try {
        const started = await controller.run("check image", { attachments: [{ name: "shot.png", mediaType: "image/png", data: VALID_PNG }] });
        assert.equal(started.ok, true);
        while (controller.getSnapshot().state.kind !== "idle") {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        assert.equal(controller.getSnapshot().lastPrimaryResult?.status, "completed");
      } finally {
        await controller.shutdown();
      }
    }
  });
});

describe("telegramAutonomy per-binding grants", () => {
  it("parses messageThreadId and telegramAutonomyBindings, activates only matching projectDirectory, and rejects duplicate bindings", async () => {
    const root = await makeDir("serika-tg-autonomy-");
    const ws = join(root, "ws");
    const otherWs = join(root, "other-ws");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(ws, { recursive: true });
    await mkdir(otherWs, { recursive: true });
    const cfgPath = join(root, "config.json");

    // Valid legacy single grant + multi-binding array (only matching projectDirectory activates)
    await writeFile(cfgPath, JSON.stringify({
      version: 2,
      projectDirectory: ws,
      authorizedDirectories: [{ path: ws, access: "readwrite" }],
      modules: {},
      telegramAutonomy: { authorizedDirectory: ws, botId: 1, userId: 42, chatId: 42 },
      telegramAutonomyBindings: [
        { authorizedDirectory: ws, botId: 1, userId: 42, chatId: 42, messageThreadId: 101 },
        { authorizedDirectory: ws, botId: 2, userId: 42, chatId: 42, messageThreadId: null },
        { authorizedDirectory: otherWs, botId: 3, userId: 42, chatId: 42, messageThreadId: 202 },
      ],
    }));
    const resolved = await resolveTuiModuleConfig({ configPath: cfgPath }, { cwd: root });
    assert.deepEqual(resolved.telegramAutonomy, { directory: ws, botId: 1, userId: 42, chatId: 42 });
    assert.deepEqual(resolved.telegramAutonomyBindings, [
      { directory: ws, botId: 1, userId: 42, chatId: 42, messageThreadId: 101 },
      { directory: ws, botId: 2, userId: 42, chatId: 42, messageThreadId: null },
    ]);

    // Duplicate (botId, chatId, messageThreadId ?? null) where omitted and null collide MUST be rejected
    assert.throws(() => parseTuiModuleConfig({
      version: 2,
      modules: {},
      telegramAutonomyBindings: [
        { authorizedDirectory: ws, botId: 1, userId: 42, chatId: 42 },
        { authorizedDirectory: ws, botId: 1, userId: 42, chatId: 42, messageThreadId: null },
      ],
    }), /Invalid TUI config schema/);

    // Duplicate positive messageThreadId MUST be rejected
    assert.throws(() => parseTuiModuleConfig({
      version: 2,
      modules: {},
      telegramAutonomyBindings: [
        { authorizedDirectory: ws, botId: 1, userId: 42, chatId: 42, messageThreadId: 101 },
        { authorizedDirectory: ws, botId: 1, userId: 42, chatId: 42, messageThreadId: 101 },
      ],
    }), /Invalid TUI config schema/);

    // Non-positive messageThreadId MUST be rejected
    assert.throws(() => parseTuiModuleConfig({
      version: 2,
      modules: {},
      telegramAutonomy: { authorizedDirectory: ws, botId: 1, userId: 42, chatId: 42, messageThreadId: 0 },
    }), /Invalid TUI config schema/);
  });

  it("never widens main private chat telegramAutonomy to Topic 101 or Bot 2 inside createRuntimeApp", async () => {
    const root = await makeDir("serika-tg-app-autonomy-");
    const ws = join(root, "ws");
    const { mkdir } = await import("node:fs/promises");
    await mkdir(ws, { recursive: true });
    const cfgPath = join(root, "config.json");
    await writeFile(cfgPath, JSON.stringify({
      version: 2,
      projectDirectory: ws,
      authorizedDirectories: [{ path: ws, access: "readwrite" }],
      modules: { shell: { enabled: true } },
      telegramAutonomy: { authorizedDirectory: ws, botId: 1, userId: 42, chatId: 42 },
    }));

    let activeInbound: { botId: number; messageThreadId: number | null } = { botId: 1, messageThreadId: null };
    const app = await createRuntimeApp({
      directory: join(root, "tr"),
      assistant: { dataDirectory: join(root, "data"), threadId: "t-main", configPath: cfgPath },
      modelAlias: "scripted",
      model: textModel("ok"),
      output: new PassThrough(),
      cwd: root,
      desktopAutonomyHost: { home: root },
      authorizeTelegramAutonomy: (grant) =>
        activeInbound.botId === grant.botId &&
        activeInbound.messageThreadId === (grant.messageThreadId ?? null),
    });
    try {
      // Main chat (botId=1, messageThreadId=null): allowed
      assert.equal(app.beginForegroundExecution!("telegram"), true);
      await app.endForegroundExecution!();

      // Same chat, Topic 101: DENIED
      activeInbound = { botId: 1, messageThreadId: 101 };
      assert.equal(app.beginForegroundExecution!("telegram"), false);
      await app.endForegroundExecution!();

      // Different Bot (botId=2), main chat: DENIED
      activeInbound = { botId: 2, messageThreadId: null };
      assert.equal(app.beginForegroundExecution!("telegram"), false);
      await app.endForegroundExecution!();
    } finally {
      app.dispose();
    }
  });
});
