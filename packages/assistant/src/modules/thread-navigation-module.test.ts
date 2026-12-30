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
import { FOREGROUND_INSTRUCTIONS } from "../foreground-autonomy.js";
import { createModuleHost } from "../module-host.js";
import { BUILTIN_RESERVED_TOOL_NAMES } from "./mcp-module.js";
import { createThreadNavigationModule, type ThreadNavigationHost, type ThreadSwitchTarget } from "./thread-navigation-module.js";

const usage = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

function mockReply(toolCall?: { id?: string; name: string; input: unknown }, text = "好的。") {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start" as const, warnings: [] },
        ...(toolCall
          ? [{ type: "tool-call" as const, toolCallId: toolCall.id ?? "nav-1", toolName: toolCall.name, input: JSON.stringify(toolCall.input) }]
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
      let listCalls = 0;
      let switchCalls = 0;
      const seenToolsPerCall: string[][] = [];
      const seenByScenario: Record<string, string[]> = {};
      let currentScenario = "bg";
      let plan: Array<{ id: string; name: string; input: unknown }> = [];
      let stepInRun = 0;
      const navApp = await createRuntimeApp({
        directory: join(root, "nav-transcripts"),
        assistant: { threadId: "nav", configPath, dataDirectory: dataDir },
        modelAlias: "mock",
        project: { id: "proj-1", name: "ws", directory: workspace, kind: "folder" },
        model: new MockLanguageModelV3({
          doStream: async (opts) => {
            seenToolsPerCall.push((opts.tools ?? []).map((t) => t.name));
            (seenByScenario[currentScenario] ??= []).push(opts.prompt.filter((m) => m.role === "system").map((m) => m.content).join("\n"));
            const next = plan[stepInRun++];
            if (next) return mockReply({ id: next.id, name: next.name, input: next.input });
            return mockReply(undefined, "完成");
          },
        }),
        output: new PassThrough(),
        env: {},
        cwd: root,
        threadNavigation: {
          canNavigate: () => canNavigate,
          list: async () => { listCalls++; return { ok: true, value: { currentTitle: "主对话", threads: [] } }; },
          requestSwitch: async () => { switchCalls++; return { ok: true, value: { action: "create", deferred: true, message: "staged" } }; },
        },
      });
      navApp.enableExecutionRecords();
      let approvalCount = 0;
      const offConfirm = navApp.toolConfirmation!.subscribePending((p) => {
        if (p?.preview.trim()) {
          approvalCount++;
          navApp.toolConfirmation!.resolveApproval({ approvalId: p.approvalId, decision: "deny" });
        }
      });
      const runWithPlan = async (id: string, text: string, calls: typeof plan) => {
        plan = calls;
        stepInRun = 0;
        navApp.toolConfirmation!.beginRun();
        try {
          const handle = await navApp.runtime.run({
            agentId: navApp.agentId,
            threadId: navApp.threadId,
            messages: [{ id, role: "user", parts: [{ type: "text", text }] }],
          });
          const res = await handle.result;
          assert.equal(res.status, "completed", JSON.stringify(res.error ?? null));
          return res.runId;
        } finally {
          navApp.toolConfirmation!.endRun();
        }
      };
      try {
        // 1) Non-foreground Run keeps 0:tools & 1:system stable, yet soft-rejects thread_list/thread_switch.
        currentScenario = "bg";
        const bgRunId = await runWithPlan("u-bg", "后台执行", [
          { id: "bg-list", name: "thread_list", input: {} },
          { id: "bg-sw", name: "thread_switch", input: { action: "create" } },
        ]);
        const bgRec = await navApp.executionRecords.getRun(navApp.threadId, bgRunId);
        assert.equal(bgRec?.tools.length, 2);
        for (const toolRec of bgRec!.tools) {
          assert.equal(toolRec.startedAt, null);
          assert.match(toolRec.errorPreview ?? "", /THREAD_NAVIGATION_FORBIDDEN/);
        }
        assert.equal(listCalls, 0);
        assert.equal(switchCalls, 0);
        assert.equal(approvalCount, 0);

        // 2) Foreground desktop ordinary chat executes thread_switch cleanly with no y/n prompt.
        currentScenario = "desktop-fg";
        navApp.beginForegroundExecution!("desktop");
        await runWithPlan("u-fg", "新开个对话", [{ id: "fg-sw", name: "thread_switch", input: { action: "create" } }]);
        await navApp.endForegroundExecution!();
        assert.equal(switchCalls, 1);
        assert.equal(approvalCount, 0);

        // 3) Host canNavigate() === false (e.g. forwarded Telegram message) keeps prefix stable and soft-rejects.
        currentScenario = "telegram-fwd";
        canNavigate = false;
        navApp.beginForegroundExecution!("telegram");
        const fwdRunId = await runWithPlan("u-fwd", "切对话", [
          { id: "fwd-list", name: "thread_list", input: {} },
          { id: "fwd-sw", name: "thread_switch", input: { action: "create" } },
        ]);
        await navApp.endForegroundExecution!();
        const fwdRec = await navApp.executionRecords.getRun(navApp.threadId, fwdRunId);
        assert.equal(fwdRec?.tools.length, 2);
        for (const toolRec of fwdRec!.tools) {
          assert.equal(toolRec.startedAt, null);
          assert.match(toolRec.errorPreview ?? "", /THREAD_NAVIGATION_FORBIDDEN/);
        }
        assert.equal(listCalls, 0);
        assert.equal(switchCalls, 1);
        assert.equal(approvalCount, 0);

        // 4) WorkTask context keeps prefix stable and soft-rejects thread_list, thread_switch, and work_task_create without confirmation cards or persistence.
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
          currentScenario = "desktop-wt";
          navApp.beginForegroundExecution!("desktop", undefined, { workTaskId: createdTask.value.id });
          navApp.workTaskContext.begin(createdTask.value);
          const wtRunId = await runWithPlan("u-wt", "继续任务", [
            { id: "wt-list", name: "thread_list", input: {} },
            { id: "wt-sw", name: "thread_switch", input: { action: "create" } },
            { id: "wt-create", name: "work_task_create", input: { goal: "嵌套任务", constraints: [], acceptance: [{ id: "h", description: "人工", method: "human", required: true, verification: { kind: "human" } }] } },
          ]);
          navApp.workTaskContext.end();
          await navApp.endForegroundExecution!();
          const wtRec = await navApp.executionRecords.getRun(navApp.threadId, wtRunId);
          assert.ok(wtRec);
          assert.equal(wtRec.tools.length, 3);
          assert.deepEqual(wtRec.tools.map((item) => item.toolName).sort(), ["thread_list", "thread_switch", "work_task_create"]);
          for (const item of wtRec.tools) {
            assert.equal(item.startedAt, null);
            assert.match(item.errorPreview ?? "", item.toolName === "work_task_create" ? /WORK_TASK_ORDINARY_CHAT_ONLY/ : /THREAD_NAVIGATION_FORBIDDEN/);
          }
          assert.equal(listCalls, 0);
          assert.equal(switchCalls, 1);
          assert.equal(approvalCount, 0);
          const tasksAfter = await navApp.workTasks!.list();
          assert.equal(tasksAfter.ok && tasksAfter.value.length, 1);
        }

        // Prefix stability across background, desktop foreground, telegram forwarded, and WorkTask contexts:
        const baseTools = [...seenToolsPerCall[0]!].sort();
        assert.ok(baseTools.includes("thread_list") && baseTools.includes("thread_switch") && baseTools.includes("work_task_create"));
        for (const tools of seenToolsPerCall) {
          assert.deepEqual([...tools].sort(), baseTools);
        }
        const desktopFg = seenByScenario["desktop-fg"]!;
        const desktopWt = seenByScenario["desktop-wt"]!;
        const bg = seenByScenario["bg"]!;
        const tgFwd = seenByScenario["telegram-fwd"]!;
        assert.ok(desktopFg.length > 0 && desktopWt.length > 0 && bg.length > 0 && tgFwd.length > 0);
        // Same-channel foreground Runs (ordinary desktop chat vs WorkTask) share an identical 1:system prompt.
        for (const sys of [...desktopFg, ...desktopWt]) assert.equal(sys, desktopFg[0]);
        // Background differs only by omitting FOREGROUND_INSTRUCTIONS.
        for (const sys of bg) assert.equal(sys, desktopFg[0]!.replace("\n" + FOREGROUND_INSTRUCTIONS, ""));
        // Telegram differs only by its channel-specific directoryAuthorization block, never by tools list.
        for (const sys of tgFwd) assert.equal(sys, tgFwd[0]);
        assert.match(tgFwd[0]!, /"directoryAuthorization"/);
        assert.equal(desktopFg[0]!.includes('"directoryAuthorization"'), false);
      } finally {
        offConfirm();
        navApp.dispose();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
