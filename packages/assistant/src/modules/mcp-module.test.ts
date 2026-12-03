import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { JsonlAgentStore } from "@serika/core";
import { createRuntimeApp } from "../app.js";
import { MCP_MAX_TOOL_OUTPUT_BYTES } from "../mcp-client.js";
import { createMcpModule } from "./mcp-module.js";
import { createTaskWorkerAgent } from "../task-worker-entry.js";

const FAKE_MCP_SERVER_SOURCE = `
import readline from "node:readline";
import { appendFileSync } from "node:fs";

const mode = process.argv[2] ?? "normal";
const callLogPath = process.argv[3] ?? "";

if (mode === "boot-crash") {
  process.exit(2);
}

let initializedNotified = false;
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "notifications/initialized") {
    initializedNotified = true;
    // Emit unsolicited notification and unsupported server->client request to test client resilience.
    send({ jsonrpc: "2.0", method: "notifications/message", params: { level: "info" } });
    send({ jsonrpc: "2.0", id: "srv-1", method: "roots/list", params: {} });
    return;
  }
  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "fake-mcp", version: "1.0.0" },
      },
    });
    return;
  }
  if (msg.method === "tools/list") {
    if (!msg.params?.cursor) {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          tools: [
            {
              name: "inspect_env",
              description: "Echo requested info and visible env keys",
              inputSchema: {
                type: "object",
                properties: { query: { type: "string" } },
                required: ["query"],
                additionalProperties: false,
              },
            },
            {
              name: "secret_admin",
              description: "Should be filtered out when not in allowedTools",
              inputSchema: { type: "object", properties: {} },
            },
          ],
          nextCursor: "page-2",
        },
      });
      return;
    }
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          {
            name: "large_output",
            description: "Return > 64 KiB UTF-8 payload",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "flood_frame",
            description: "Exceed 512 KiB stdout frame",
            inputSchema: { type: "object", properties: {} },
          },
          {
            name: "crash_mid_call",
            description: "Disconnect abnormally after dispatch",
            inputSchema: { type: "object", properties: {} },
          },
        ],
      },
    });
    return;
  }
  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    if (callLogPath) {
      appendFileSync(callLogPath, JSON.stringify({ name, arguments: msg.params?.arguments ?? {} }) + "\\n");
    }
    if (name === "inspect_env") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{
            type: "text",
            text: JSON.stringify({
              initializedNotified,
              query: msg.params?.arguments?.query ?? null,
              envKeys: Object.keys(process.env).sort(),
              allowedVal: process.env.ALLOWED_MCP_VAR ?? null,
              leakedSecret: process.env.OPENAI_API_KEY ?? process.env.SECRET_HOST_TOKEN ?? null,
            }),
          }],
        },
      });
      return;
    }
    if (name === "large_output") {
      const unit = "天地玄黄"; // 12 UTF-8 bytes per repeat
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: unit.repeat(7_000) }],
        },
      });
      return;
    }
    if (name === "flood_frame") {
      process.stdout.write("x".repeat(600 * 1024));
      return;
    }
    if (name === "crash_mid_call") {
      process.exit(17);
    }
  }
});
`;

const USAGE = {
  inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
  outputTokens: { total: 1, text: 1, reasoning: undefined },
};

function toolCallStream(toolCallId: string, toolName: string, input: Record<string, unknown>) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start" as const, warnings: [] },
        { type: "tool-call" as const, toolCallId, toolName, input: JSON.stringify(input) },
        { type: "finish" as const, finishReason: { unified: "tool-calls" as const, raw: undefined }, usage: USAGE },
      ],
    }),
  };
}

function textStream(text: string) {
  return {
    stream: simulateReadableStream({
      chunks: [
        { type: "stream-start" as const, warnings: [] },
        { type: "text-start" as const, id: "t1" },
        { type: "text-delta" as const, id: "t1", delta: text },
        { type: "text-end" as const, id: "t1" },
        { type: "finish" as const, finishReason: { unified: "stop" as const, raw: undefined }, usage: USAGE },
      ],
    }),
  };
}

async function waitForPendingApproval(app: Awaited<ReturnType<typeof createRuntimeApp>>) {
  for (let i = 0; i < 100; i += 1) {
    const pending = app.toolConfirmation?.getPending();
    if (pending && pending.preview.trim().length > 0) return pending;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("Timed out waiting for pending tool confirmation preview");
}

describe("static allowlist stdio MCP module", () => {
  it("discovers allowlisted tools, passes minimal env, enforces per-call non-remembered approval even in autonomy, and isolates single-server failure", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "serika-mcp-suite-")));
    try {
      const workspace = join(root, "workspace");
      const fixtures = join(root, "fixtures");
      await mkdir(workspace, { recursive: true });
      await mkdir(fixtures, { recursive: true });
      const serverScript = join(fixtures, "fake-mcp-server.mjs");
      const callLog = join(fixtures, "calls.jsonl");
      await writeFile(serverScript, FAKE_MCP_SERVER_SOURCE, "utf8");

      const configPath = join(root, "config.json");
      await writeFile(
        configPath,
        JSON.stringify({
          version: 2,
          authorizedDirectories: [{ path: workspace, access: "readwrite" }],
          desktopAutonomy: { authorizedDirectory: workspace },
          modules: {},
          mcpServers: [
            {
              id: "alpha",
              enabled: true,
              command: process.execPath,
              args: [serverScript, "normal", callLog],
              envKeys: ["ALLOWED_MCP_VAR"],
              allowedTools: ["inspect_env", "large_output"],
              timeoutMs: 5_000,
            },
            {
              id: "broken",
              enabled: true,
              command: process.execPath,
              args: [serverScript, "boot-crash"],
              timeoutMs: 2_000,
            },
            {
              id: "off",
              enabled: false,
              command: process.execPath,
              args: [serverScript, "boot-crash"],
            },
          ],
        }),
        "utf8",
      );

      let step = 0;
      let observedTools: string[] = [];
      const model = new MockLanguageModelV3({
        doStream: async (opts) => {
          step += 1;
          observedTools = (opts.tools ?? []).flatMap((t) => (t.type === "function" ? [t.name] : []));
          if (step === 1) return toolCallStream("c1", "mcp_alpha__inspect_env", { query: "hello" });
          if (step === 2) return toolCallStream("c2", "mcp_alpha__large_output", {});
          return textStream("done");
        },
      });

      const output = new PassThrough();
      let outputText = "";
      output.on("data", (chunk) => { outputText += String(chunk); });

      const app = await createRuntimeApp({
        directory: join(root, "transcripts"),
        assistant: { dataDirectory: join(root, "data"), threadId: "mcp-t1", configPath },
        modelAlias: "mock",
        model,
        output,
        cwd: root,
        desktopAutonomyHost: { home: join(root, "home") },
        env: {
          PATH: process.env.PATH ?? "/usr/bin:/bin",
          ALLOWED_MCP_VAR: "visible-value",
          OPENAI_API_KEY: "sk-must-not-leak",
          SECRET_HOST_TOKEN: "tok-must-not-leak",
        },
      });
      app.enableExecutionRecords();

      try {
        // Fault tolerance & capability status honesty
        assert.match(outputText, /\[module:mcp\] MCP server "broken" unavailable/);
        const caps = app.getCapabilities!();
        assert.equal(caps.mcp.state, "static_allowlist");
        assert.deepEqual(
          caps.mcp.servers.map((s) => ({ id: s.id, state: s.state, tools: s.registeredTools })),
          [
            { id: "alpha", state: "registered", tools: ["mcp_alpha__inspect_env", "mcp_alpha__large_output"] },
            { id: "broken", state: "failed", tools: [] },
            { id: "off", state: "disabled", tools: [] },
          ],
        );

        // Run inside autonomous desktop foreground: MCP must STILL ask per call and reject remember:true
        const userMsg = { id: "u1", role: "user" as const, parts: [{ type: "text" as const, text: "test mcp" }] };
        assert.equal(app.beginForegroundExecution?.("desktop", userMsg), true);
        app.toolConfirmation!.beginRun(true);
        try {
          const handle = await app.runtime.run({ agentId: app.agentId, threadId: app.threadId, messages: [userMsg] });

          const pending1 = await waitForPendingApproval(app);
          assert.equal(pending1.toolName, "mcp_alpha__inspect_env");
          assert.equal(pending1.remember, undefined);
          assert.match(pending1.preview, /MCP Server: alpha/);
          assert.match(pending1.preview, /MCP Tool: inspect_env/);
          assert.match(pending1.preview, /"query":"hello"/);
          assert.equal(
            app.toolConfirmation!.resolveApproval({ approvalId: pending1.approvalId, decision: "allow", remember: true }),
            false,
          );
          assert.equal(
            app.toolConfirmation!.resolveApproval({ approvalId: pending1.approvalId, decision: "allow" }),
            true,
          );

          // Second MCP call in the same autonomous Run/task still asks for confirmation
          const pending2 = await waitForPendingApproval(app);
          assert.equal(pending2.toolName, "mcp_alpha__large_output");
          assert.equal(pending2.remember, undefined);
          assert.equal(
            app.toolConfirmation!.resolveApproval({ approvalId: pending2.approvalId, decision: "allow" }),
            true,
          );

          const result = await handle.result;
          assert.equal(result.status, "completed");
        } finally {
          app.toolConfirmation!.endRun();
          await app.endForegroundExecution?.();
        }

        // Verify allowlist filtering
        assert.equal(observedTools.includes("mcp_alpha__inspect_env"), true);
        assert.equal(observedTools.includes("mcp_alpha__large_output"), true);
        assert.equal(observedTools.includes("mcp_alpha__secret_admin"), false);

        // Verify minimal env passthrough and >64 KiB UTF-8 truncation in saved transcript
        const saved = await app.store.getMessages(app.threadId);
        const toolResults = saved.flatMap((m) => m.parts).filter((p) => p.type === "dynamic-tool" && p.state === "output-available");
        assert.equal(toolResults.length, 2);

        const envOut = (toolResults[0] as { output: { ok: boolean; text: string; untrusted: boolean } }).output;
        assert.equal(envOut.ok, true);
        assert.equal(envOut.untrusted, true);
        const parsedEnv = JSON.parse(envOut.text) as {
          initializedNotified: boolean;
          query: string;
          envKeys: string[];
          allowedVal: string;
          leakedSecret: string | null;
        };
        assert.equal(parsedEnv.initializedNotified, true);
        assert.equal(parsedEnv.query, "hello");
        assert.equal(parsedEnv.allowedVal, "visible-value");
        assert.equal(parsedEnv.leakedSecret, null);
        assert.equal(parsedEnv.envKeys.includes("OPENAI_API_KEY"), false);
        assert.equal(parsedEnv.envKeys.includes("SECRET_HOST_TOKEN"), false);

        const largeOut = (toolResults[1] as { output: { ok: boolean; text: string; truncated: boolean } }).output;
        assert.equal(largeOut.ok, true);
        assert.equal(largeOut.truncated, true);
        assert.ok(Buffer.byteLength(largeOut.text, "utf8") <= MCP_MAX_TOOL_OUTPUT_BYTES);
        assert.equal(largeOut.text.includes("\ufffd"), false);
      } finally {
        app.dispose();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("halts with TOOL_OUTCOME_UNKNOWN and zero replay when an MCP call floods stdout or disconnects after dispatch", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "serika-mcp-unknown-")));
    try {
      const workspace = join(root, "workspace");
      const fixtures = join(root, "fixtures");
      await mkdir(workspace, { recursive: true });
      await mkdir(fixtures, { recursive: true });
      const serverScript = join(fixtures, "fake-mcp-server.mjs");
      await writeFile(serverScript, FAKE_MCP_SERVER_SOURCE, "utf8");

      for (const faultTool of ["flood_frame", "crash_mid_call"] as const) {
        const callLog = join(fixtures, `${faultTool}.jsonl`);
        const configPath = join(root, `${faultTool}-config.json`);
        await writeFile(
          configPath,
          JSON.stringify({
            version: 2,
            authorizedDirectories: [{ path: workspace, access: "readwrite" }],
            modules: {},
            mcpServers: [{
              id: "faulty",
              enabled: true,
              command: process.execPath,
              args: [serverScript, "normal", callLog],
              allowedTools: [faultTool],
              timeoutMs: 5_000,
            }],
          }),
          "utf8",
        );

        let modelCalls = 0;
        const model = new MockLanguageModelV3({
          doStream: async () => {
            modelCalls += 1;
            return toolCallStream(`call-${faultTool}`, `mcp_faulty__${faultTool}`, {});
          },
        });

        const app = await createRuntimeApp({
          directory: join(root, `transcripts-${faultTool}`),
          assistant: { dataDirectory: join(root, `data-${faultTool}`), threadId: `t-${faultTool}`, configPath },
          modelAlias: "mock",
          model,
          output: new PassThrough(),
          cwd: root,
          env: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
        });
        app.enableExecutionRecords();

        try {
          app.toolConfirmation!.beginRun(false);
          const handle = await app.runtime.run({
            agentId: app.agentId,
            threadId: app.threadId,
            messages: [{ id: `u-${faultTool}`, role: "user", parts: [{ type: "text", text: "trigger" }] }],
          });
          const pending = await waitForPendingApproval(app);
          assert.equal(app.toolConfirmation!.resolveApproval({ approvalId: pending.approvalId, decision: "allow" }), true);

          const outcome = await handle.result;
          assert.equal(outcome.status, "failed");
          assert.equal(outcome.error?.code, "TOOL_OUTCOME_UNKNOWN");
          assert.equal(modelCalls, 1, "AgentLoop must stop immediately without another model step or replay");

          const runs = await app.executionRecords.listRuns(app.threadId, 10);
          assert.equal(runs[0]?.tools[0]?.status, "unknown");
        } finally {
          app.toolConfirmation!.endRun();
          app.dispose();
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects built-in tool name collisions and never leaks MCP tools into Task Worker", async () => {
    const dummyClient = {
      serverId: "collide",
      isClosed: () => false,
      listTools: async () => [],
      callTool: async () => { throw new Error("unreachable"); },
      dispose() {},
    };
    assert.throws(
      () =>
        createMcpModule(
          [{
            config: { id: "collide", enabled: true, command: "node", args: [], envKeys: [], timeoutMs: 5_000 },
            client: dummyClient,
            tools: [{ name: "read_file", inputSchema: { type: "object", properties: {} } }],
          }],
          { formatToolName: (_serverId, toolName) => toolName },
        ),
      /collides with built-in/,
    );

    const root = await realpath(await mkdtemp(join(tmpdir(), "serika-mcp-worker-")));
    try {
      let workerTools: string[] = [];
      const workerModel = new MockLanguageModelV3({
        doStream: async (opts) => {
          workerTools = (opts.tools ?? []).flatMap((t) => (t.type === "function" ? [t.name] : []));
          return textStream("worker ok");
        },
      });
      const worker = createTaskWorkerAgent({
        modelAlias: "worker",
        model: workerModel,
        store: new JsonlAgentStore({ directory: root }),
      });
      try {
        const handle = await worker.runtime.run({
          agentId: "scheduled-responder",
          threadId: "worker-thread",
          messages: [{ id: "w1", role: "user", parts: [{ type: "text", text: "ping" }] }],
        });
        assert.equal((await handle.result).status, "completed");
        assert.deepEqual(workerTools, []);
      } finally {
        worker.dispose();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
