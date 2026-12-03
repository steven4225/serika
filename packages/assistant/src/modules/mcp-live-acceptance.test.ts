import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { createRuntimeApp } from "../app.js";
import { createDemoModel } from "../demo-model.js";
import { inspectCliModelConfig, resolveAssistantModel } from "../model-config.js";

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

const REAL_FILESYSTEM_MCP_PACKAGE = "@modelcontextprotocol/server-filesystem@2.4.1";

async function resolveNpmCache(root: string): Promise<string> {
  const configured = process.env.SERIKA_MCP_NPM_CACHE?.trim() || process.env.NPM_CONFIG_CACHE?.trim();
  if (configured) return configured;
  const localCache = join(root, "npm-cache");
  await mkdir(localCache, { recursive: true });
  return localCache;
}

async function waitForPendingApproval(app: Awaited<ReturnType<typeof createRuntimeApp>>, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pending = app.toolConfirmation?.getPending();
    if (pending && pending.preview.trim().length > 0) return pending;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("Timed out waiting for pending MCP approval preview");
}

describe("opt-in real MCP server acceptance", { skip: process.env.SERIKA_REAL_MCP_ACCEPTANCE !== "1" }, () => {
  it("drives official @modelcontextprotocol/server-filesystem@2.4.1 with allowlist filtering, programmatic approval via the real confirmation hook, and built-in read_file coexistence", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "serika-real-mcp-")));
    try {
      const workspace = join(root, "workspace");
      const mcpFsDir = join(root, "mcp-fs-sandbox");
      await mkdir(workspace, { recursive: true });
      await mkdir(mcpFsDir, { recursive: true });
      const npmCache = await resolveNpmCache(root);

      const marker = `REAL-MCP-FS-${randomUUID()}`;
      const probePath = join(mcpFsDir, "probe.txt");
      await writeFile(probePath, `${marker}\n`, "utf8");
      await writeFile(join(workspace, "builtin.txt"), "BUILTIN-WORKSPACE-FILE\n", "utf8");

      const configPath = join(root, "config.json");
      await writeFile(
        configPath,
        JSON.stringify({
          version: 2,
          authorizedDirectories: [{ path: workspace, access: "readwrite" }],
          modules: { "read-file": { enabled: true } },
          mcpServers: [
            {
              id: "fs",
              enabled: true,
              command: "npx",
              args: ["-y", REAL_FILESYSTEM_MCP_PACKAGE, mcpFsDir],
              envKeys: ["NPM_CONFIG_CACHE"],
              allowedTools: ["read_file", "list_directory"],
              timeoutMs: 20_000,
            },
          ],
        }),
        "utf8",
      );

      let step = 0;
      let modelToolNames: string[] = [];
      const model = new MockLanguageModelV3({
        doStream: async (opts) => {
          step += 1;
          modelToolNames = (opts.tools ?? []).flatMap((t) => (t.type === "function" ? [t.name] : []));
          if (step === 1) return toolCallStream("real-1", "mcp_fs__list_directory", { path: mcpFsDir });
          if (step === 2) return toolCallStream("real-2", "mcp_fs__read_file", { path: probePath });
          return textStream("real mcp verified");
        },
      });

      const app = await createRuntimeApp({
        directory: join(root, "transcripts"),
        assistant: { dataDirectory: join(root, "data"), threadId: "real-mcp-thread", configPath },
        modelAlias: "mock",
        model,
        output: new PassThrough(),
        cwd: root,
        env: {
          PATH: process.env.PATH ?? "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
          NPM_CONFIG_CACHE: npmCache,
        },
      });
      app.enableExecutionRecords();

      try {
        // Built-in read_file/list_directory and namespaced mcp_fs__* coexist without collision;
        // unlisted server-filesystem tools (write_file, edit_file, move_file, etc.) are filtered out.
        const capTools = app.getCapabilities!().tools;
        assert.equal(capTools.includes("read_file"), true);
        assert.equal(capTools.includes("list_directory"), true);
        assert.equal(capTools.includes("mcp_fs__read_file"), true);
        assert.equal(capTools.includes("mcp_fs__list_directory"), true);
        assert.equal(capTools.includes("mcp_fs__write_file"), false);
        assert.equal(capTools.includes("mcp_fs__edit_file"), false);
        assert.equal(capTools.includes("mcp_fs__move_file"), false);

        app.toolConfirmation!.beginRun(false);
        try {
          const handle = await app.runtime.run({
            agentId: app.agentId,
            threadId: app.threadId,
            messages: [{ id: "u-real-1", role: "user", parts: [{ type: "text", text: "list and read mcp fs probe" }] }],
          });

          const approval1 = await waitForPendingApproval(app);
          assert.equal(approval1.toolName, "mcp_fs__list_directory");
          assert.equal(approval1.remember, undefined);
          assert.equal(
            app.toolConfirmation!.resolveApproval({ approvalId: approval1.approvalId, decision: "allow", remember: true }),
            false,
          );
          assert.equal(
            app.toolConfirmation!.resolveApproval({ approvalId: approval1.approvalId, decision: "allow" }),
            true,
          );

          const approval2 = await waitForPendingApproval(app);
          assert.equal(approval2.toolName, "mcp_fs__read_file");
          assert.equal(approval2.remember, undefined);
          assert.equal(
            app.toolConfirmation!.resolveApproval({ approvalId: approval2.approvalId, decision: "allow" }),
            true,
          );

          const outcome = await handle.result;
          assert.equal(outcome.status, "completed");
        } finally {
          app.toolConfirmation!.endRun();
        }

        assert.equal(modelToolNames.includes("read_file"), true);
        assert.equal(modelToolNames.includes("mcp_fs__read_file"), true);
        assert.equal(modelToolNames.includes("mcp_fs__write_file"), false);

        const saved = await app.store.getMessages(app.threadId);
        const outputs = saved
          .flatMap((m) => m.parts)
          .filter((p) => p.type === "dynamic-tool" && p.state === "output-available")
          .map((p) => ({ name: p.toolName, output: p.output as { ok: boolean; text: string; untrusted: boolean } }));
        assert.equal(outputs.length, 2);
        assert.equal(outputs[0]?.name, "mcp_fs__list_directory");
        assert.equal(outputs[0]?.output.ok, true);
        assert.match(outputs[0]?.output.text ?? "", /probe\.txt/);
        assert.equal(outputs[1]?.name, "mcp_fs__read_file");
        assert.equal(outputs[1]?.output.ok, true);
        assert.equal(outputs[1]?.output.untrusted, true);
        assert.match(outputs[1]?.output.text ?? "", new RegExp(marker));

        const runs = await app.executionRecords.listRuns(app.threadId, 5);
        assert.deepEqual(
          runs[0]?.tools.map((t) => ({ name: t.toolName, status: t.status })),
          [
            { name: "mcp_fs__list_directory", status: "completed" },
            { name: "mcp_fs__read_file", status: "completed" },
          ],
        );
      } finally {
        app.dispose();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it(
    "completes a live-model + real-MCP end-to-end turn with programmatic approval via the real confirmation hook",
    { skip: process.env.SERIKA_REAL_MCP_LIVE_MODEL !== "1" },
    async () => {
      const inspected = inspectCliModelConfig(process.env);
      assert.equal(inspected.error, undefined, inspected.error ?? "Model config invalid");
      assert.notEqual(inspected.alias, "mock/default", "Live MCP acceptance requires a real model credential");

      const root = await realpath(await mkdtemp(join(tmpdir(), "serika-live-model-mcp-")));
      try {
        const workspace = join(root, "workspace");
        const mcpFsDir = join(root, "mcp-fs-live");
        await mkdir(workspace, { recursive: true });
        await mkdir(mcpFsDir, { recursive: true });
        const npmCache = await resolveNpmCache(root);

        const nonce = `SERIKA-MCP-NONCE-${randomUUID().slice(0, 12)}`;
        const probePath = join(mcpFsDir, "token.txt");
        await writeFile(probePath, `${nonce}\n`, "utf8");

        const configPath = join(root, "config.json");
        await writeFile(
          configPath,
          JSON.stringify({
            version: 2,
            authorizedDirectories: [{ path: workspace, access: "readwrite" }],
            modules: {},
            mcpServers: [
              {
                id: "fs",
                enabled: true,
                command: "npx",
                args: ["-y", REAL_FILESYSTEM_MCP_PACKAGE, mcpFsDir],
                envKeys: ["NPM_CONFIG_CACHE"],
                allowedTools: ["read_file"],
                timeoutMs: 20_000,
              },
            ],
          }),
          "utf8",
        );

        const resolvedModel = resolveAssistantModel(createDemoModel, process.env, { disableThinking: true });
        const app = await createRuntimeApp({
          directory: join(root, "transcripts"),
          assistant: { dataDirectory: join(root, "data"), threadId: "live-model-mcp", configPath },
          modelAlias: resolvedModel.modelAlias,
          model: resolvedModel.model,
          backgroundModel: resolvedModel.backgroundModel,
          output: new PassThrough(),
          cwd: root,
          env: {
            ...process.env,
            PATH: process.env.PATH ?? "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
            NPM_CONFIG_CACHE: npmCache,
          },
        });
        app.enableExecutionRecords();

        let approvedCalls = 0;
        const unsubscribe = app.toolConfirmation!.subscribePending((pending) => {
          if (!pending || pending.preview.trim().length === 0) return;
          assert.equal(pending.toolName, "mcp_fs__read_file");
          assert.equal(pending.remember, undefined);
          assert.equal(
            app.toolConfirmation!.resolveApproval({ approvalId: pending.approvalId, decision: "allow", remember: true }),
            false,
          );
          if (app.toolConfirmation!.resolveApproval({ approvalId: pending.approvalId, decision: "allow" })) {
            approvedCalls += 1;
          }
        });

        try {
          app.toolConfirmation!.beginRun(false);
          try {
            const handle = await app.runtime.run({
              agentId: app.agentId,
              threadId: app.threadId,
              messages: [{
                id: "u-live-1",
                role: "user",
                parts: [{
                  type: "text",
                  text: `Use mcp_fs__read_file to read the exact file "${probePath}" and reply with its exact contents verbatim.`,
                }],
              }],
            });
            const result = await handle.result;
            assert.equal(result.status, "completed");
            assert.ok(approvedCalls >= 1, "Live model must trigger at least one confirmed MCP tool call");
            assert.match(result.text ?? "", new RegExp(nonce));
          } finally {
            app.toolConfirmation!.endRun();
            await app.settleModelUsage?.();
          }

          const runs = await app.executionRecords.listRuns(app.threadId, 5);
          assert.equal(runs[0]?.tools[0]?.toolName, "mcp_fs__read_file");
          assert.equal(runs[0]?.tools[0]?.status, "completed");
          console.log(JSON.stringify({
            liveMcpAcceptance: "passed",
            modelAlias: resolvedModel.modelAlias,
            modelId: resolvedModel.modelId,
            approvedCalls,
            toolName: runs[0]?.tools[0]?.toolName,
            toolStatus: runs[0]?.tools[0]?.status,
          }));
        } finally {
          unsubscribe();
          app.dispose();
        }
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});
