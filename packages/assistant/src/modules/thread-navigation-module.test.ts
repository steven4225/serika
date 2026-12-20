import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import type { RegisteredTool } from "@serika/ai-sdk-adapter";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { createRuntimeApp } from "../app.js";
import { createModuleHost } from "../module-host.js";
import { BUILTIN_RESERVED_TOOL_NAMES } from "./mcp-module.js";
import { createThreadNavigationModule, type ThreadNavigationHost, type ThreadSwitchTarget } from "./thread-navigation-module.js";

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

function mockReply(toolCall?: { name: string; input: unknown }, text = "好的。") {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start" as const, warnings: [] },
        ...(toolCall
          ? [{ type: "tool-call" as const, toolCallId: "nav-1", toolName: toolCall.name, input: JSON.stringify(toolCall.input) }]
          : [{ type: "text-start" as const, id: "t" }, { type: "text-delta" as const, id: "t", delta: text }, { type: "text-end" as const, id: "t" }]),
        { type: "finish" as const, finishReason: { unified: toolCall ? ("tool-calls" as const) : ("stop" as const), raw: undefined }, usage },
      ],
    }),
  };
}

describe("thread-navigation-module", () => {
  it("reserves tool names against MCP shadowing, trims queries, validates schema bounds, and enforces allowed()", async () => {
    assert.equal(BUILTIN_RESERVED_TOOL_NAMES.has("thread_list"), true);
    assert.equal(BUILTIN_RESERVED_TOOL_NAMES.has("thread_switch"), true);

    let permitted = true;
    const listQueries: Array<string | undefined> = [];
    const switches: ThreadSwitchTarget[] = [];
    const navHost: ThreadNavigationHost = {
      canNavigate: () => permitted,
      list: async ({ query }) => {
        listQueries.push(query);
        return { ok: true, value: { currentTitle: "当前对话", threads: [{ threadId: "t-1", title: "报销单", current: true }] } };
      },
      requestSwitch: async (target) => {
        switches.push(target);
        return { ok: true, value: { action: target.action, deferred: true, message: "staged" } };
      },
    };
    const moduleHost = createModuleHost([createThreadNavigationModule({ host: navHost, allowed: () => permitted })], { notify: () => {} });
    assert.deepEqual(moduleHost.tools.map((t) => t.metadata.name), ["thread_list", "thread_switch"]);
    assert.match(moduleHost.sectionInstructions("body", { autonomous: false }), /thread_list/);

    const execTool = (t: RegisteredTool["tool"], input: unknown) =>
      (t.execute as (i: unknown, o: unknown) => Promise<unknown>)(input, { toolCallId: "t1", messages: [], abortSignal: new AbortController().signal, context: {} });

    const listTool = moduleHost.tools.find((t) => t.metadata.name === "thread_list")!.tool;
    const switchTool = moduleHost.tools.find((t) => t.metadata.name === "thread_switch")!.tool;

    const listed = await execTool(listTool, { query: "  报销  " });
    assert.deepEqual(listQueries, ["报销"]);
    assert.deepEqual(listed, { ok: true, value: { currentTitle: "当前对话", threads: [{ threadId: "t-1", title: "报销单", current: true }] } });

    await execTool(listTool, { query: "   " });
    assert.deepEqual(listQueries, ["报销", undefined]);

    const selected = await execTool(switchTool, { action: "select", threadId: "t-2" });
    assert.deepEqual(switches, [{ action: "select", threadId: "t-2" }]);
    assert.equal((selected as { ok: boolean }).ok, true);

    permitted = false;
    const deniedList = await execTool(listTool, { query: "报销" });
    const deniedSwitch = await execTool(switchTool, { action: "create" });
    assert.deepEqual(deniedList, {
      ok: false,
      error: {
        code: "THREAD_NAVIGATION_FORBIDDEN",
        message: "仅本人直接发起的普通前台对话可查找或切换对话；转发消息、工作任务与后台执行不可调用。",
      },
    });
    assert.deepEqual(deniedSwitch, deniedList);
    assert.equal(switches.length, 1);
  });

  it("exposes navigation tools only in foreground ordinary chat and hides/blocks them in CLI, background, WorkTask, or blocked host contexts", async () => {
    const root = await mkdtemp(join(tmpdir(), "serika-thread-nav-app-"));
    try {
      const workspace = join(root, "workspace");
      const dataDir = join(root, "data");
      await mkdir(workspace, { recursive: true });
      await mkdir(dataDir, { recursive: true });
      const configPath = join(root, "config.json");
      await writeFile(configPath, JSON.stringify({
        version: 2,
        projectDirectory: workspace,
        authorizedDirectories: [{ path: workspace, access: "readwrite" }],
        modules: { task: { enabled: true } },
      }));

      // Without options.threadNavigation, CLI/worker assembly never registers thread_list or thread_switch.
      const plainApp = await createRuntimeApp({
        directory: join(root, "plain-transcripts"),
        assistant: { threadId: "plain", configPath, dataDirectory: dataDir },
        modelAlias: "mock",
        model: new MockLanguageModelV3({ doStream: async () => mockReply() }),
        output: new PassThrough(),
        env: {},
        cwd: root,
      });
      assert.equal(plainApp.getCapabilities!().tools.includes("thread_list"), false);
      assert.equal(plainApp.getCapabilities!().tools.includes("thread_switch"), false);
      plainApp.dispose();

      let canNavigate = true;
      const seenToolsPerCall: string[][] = [];
      let callIndex = 0;
      const navApp = await createRuntimeApp({
        directory: join(root, "nav-transcripts"),
        assistant: { threadId: "nav", configPath, dataDirectory: dataDir },
        modelAlias: "mock",
        model: new MockLanguageModelV3({
          doStream: async (opts) => {
            const names = (opts.tools ?? []).map((t) => t.name);
            seenToolsPerCall.push(names);
            const idx = callIndex++;
            if (idx === 1) return mockReply({ name: "thread_switch", input: { action: "create" } });
            return mockReply(undefined, "完成");
          },
        }),
        output: new PassThrough(),
        env: {},
        cwd: root,
        threadNavigation: {
          canNavigate: () => canNavigate,
          list: async () => ({ ok: true, value: { currentTitle: "主对话", threads: [] } }),
          requestSwitch: async () => ({ ok: true, value: { action: "create", deferred: true, message: "staged" } }),
        },
      });
      try {
        // 1) Non-foreground Run (no beginForegroundExecution("desktop"|"telegram")) hides tools.
        const bgHandle = await navApp.runtime.run({
          agentId: navApp.agentId,
          threadId: navApp.threadId,
          messages: [{ id: "u-bg", role: "user", parts: [{ type: "text", text: "后台执行" }] }],
        });
        assert.equal((await bgHandle.result).status, "completed");
        assert.equal(seenToolsPerCall[0]!.includes("thread_switch"), false);
        assert.equal(seenToolsPerCall[0]!.includes("thread_list"), false);

        // 2) Foreground desktop ordinary chat exposes tools and executes without y/n prompt.
        navApp.beginForegroundExecution!("desktop");
        const fgHandle = await navApp.runtime.run({
          agentId: navApp.agentId,
          threadId: navApp.threadId,
          messages: [{ id: "u-fg", role: "user", parts: [{ type: "text", text: "新开个对话" }] }],
        });
        assert.equal((await fgHandle.result).status, "completed");
        await navApp.endForegroundExecution!();
        assert.equal(seenToolsPerCall[1]!.includes("thread_switch"), true);
        assert.equal(seenToolsPerCall[1]!.includes("thread_list"), true);

        // 3) Host canNavigate() === false (e.g. forwarded Telegram message) hides tools.
        canNavigate = false;
        navApp.beginForegroundExecution!("telegram");
        const fwdHandle = await navApp.runtime.run({
          agentId: navApp.agentId,
          threadId: navApp.threadId,
          messages: [{ id: "u-fwd", role: "user", parts: [{ type: "text", text: "切对话" }] }],
        });
        assert.equal((await fwdHandle.result).status, "completed");
        await navApp.endForegroundExecution!();
        assert.equal(seenToolsPerCall.at(-1)!.includes("thread_switch"), false);

        // 4) WorkTask context hides tools even when canNavigate is true.
        canNavigate = true;
        const createdTask = await navApp.workTasks!.create({
          threadId: navApp.threadId,
          goal: "整理文档",
          projectId: "proj-1",
          home: root,
          acceptance: [{ id: "a1", description: "人工验收", required: true, method: "human", verification: { kind: "human" } }],
        });
        assert.equal(createdTask.ok, true);
        if (createdTask.ok) {
          navApp.beginForegroundExecution!("desktop", undefined, { workTaskId: createdTask.value.id });
          navApp.workTaskContext.begin(createdTask.value);
          const wtHandle = await navApp.runtime.run({
            agentId: navApp.agentId,
            threadId: navApp.threadId,
            messages: [{ id: "u-wt", role: "user", parts: [{ type: "text", text: "继续任务" }] }],
          });
          assert.equal((await wtHandle.result).status, "completed");
          navApp.workTaskContext.end();
          await navApp.endForegroundExecution!();
          assert.equal(seenToolsPerCall.at(-1)!.includes("thread_switch"), false);
        }
      } finally {
        navApp.dispose();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
