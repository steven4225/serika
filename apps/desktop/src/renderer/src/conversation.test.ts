import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createAssistantController, createDemoModel, createRuntimeApp } from "@serika/assistant";
import type { AgentEvent, RunResult } from "@serika/core";
import type { UIMessage } from "ai";
import { RuntimeBridge, TeeOutput } from "../../main/runtime-bridge.js";
import { ShellProgressBuffer } from "../../shared/execution-records.js";
import type { ExecutionRunRecord, ExecutionToolRecord } from "../../shared/ui-contract.js";
import {
  annotateHistoryTools, annotateMemoryReceipts, applyEvent, applyShellProgress, canReuseReceiptHistory,
  emptyLiveRun, finishRun, overlayExecutionReceipts, overlayShellProgress, rowsFromHistory,
  rowsFromToolActivity, withSteerRecords, type ToolRow,
} from "./conversation.js";

const THREAD = "thread-1";
const RUN = "run-1";
const AT = "2026-10-16T00:00:00Z";

interface GoldenCase {
  name: string;
  toolName: string;
  input: unknown;
  output?: unknown;
  error?: { code: string; message: string };
  golden: Record<string, unknown>;
}

const goldenCases: readonly GoldenCase[] = [
  {
    name: "edit_file ok", toolName: "edit_file",
    input: { path: "src/sum.js", oldText: "a - b", newText: "a + b" },
    output: { ok: true, path: "src/sum.js", bytes: 12 },
    golden: { inputPath: "src/sum.js", fileChange: { before: "a - b", after: "a + b", truncated: false }, status: "ok", receipt: { kind: "file", path: "src/sum.js", bytes: 12 } },
  },
  {
    name: "edit_file surrogate-safe truncation", toolName: "edit_file",
    input: { path: "big.txt", oldText: "o".repeat(4_001), newText: `${"n".repeat(3_999)}😀tail` },
    output: { ok: true, path: "big.txt", bytes: 4_005 },
    golden: { inputPath: "big.txt", fileChange: { before: "o".repeat(4_000), after: "n".repeat(3_999), truncated: true }, status: "ok", receipt: { kind: "file", path: "big.txt", bytes: 4_005 } },
  },
  {
    name: "write_file returned failure", toolName: "write_file",
    input: { path: "bin.dat", content: "a\u0000b" },
    output: { ok: false, error: { code: "NOT_TEXT", message: "Content must not contain NUL bytes" } },
    golden: { inputPath: "bin.dat", fileChange: { after: "a\u0000b", truncated: false }, status: "failed", errorCode: "NOT_TEXT", receipt: undefined },
  },
  {
    name: "edit_file denied", toolName: "edit_file",
    input: { path: "src/sum.js", oldText: "a - b", newText: "a + b" },
    error: { code: "TOOL_DENIED", message: "用户拒绝了这次修改" },
    golden: { inputPath: "src/sum.js", status: "denied", receipt: undefined, errorCode: "TOOL_DENIED" },
  },
  {
    name: "read_file ok & missing", toolName: "read_file",
    input: { path: "missing.md" },
    output: { ok: false, error: { code: "FILE_NOT_FOUND", message: "File not found: missing.md" } },
    golden: { inputPath: "missing.md", status: "failed", errorCode: "FILE_NOT_FOUND", fileContent: undefined, receipt: undefined },
  },
  {
    name: "list_directory ok", toolName: "list_directory",
    input: { path: "." },
    output: { ok: true, path: ".", entries: [{ name: "src", type: "directory" }, { name: "a.md", type: "file" }] },
    golden: { inputPath: ".", fileContent: { text: "▸ src\n  a.md", truncated: false }, status: "ok", receipt: undefined },
  },
  {
    name: "shell_exec ok", toolName: "shell_exec",
    input: { command: "pnpm test", cwd: "apps/desktop", path: "ignored.txt" },
    output: { ok: true, exitCode: 0, timedOut: false, cancelled: false, output: "passed" },
    golden: { inputCommand: "pnpm test", inputCwd: "apps/desktop", inputPath: undefined, status: "ok", output: "passed", exitCode: 0 },
  },
  {
    name: "recipe_run ok", toolName: "recipe_run",
    input: { id: "build-check", expectedHash: "a".repeat(64) },
    output: { ok: true, exitCode: 0, timedOut: false, cancelled: false, output: "recipe passed" },
    golden: { status: "ok", output: "recipe passed", exitCode: 0 },
  },
];

describe("conversation projection, tool golden parity, receipts, and Shell progress", () => {
  it("produces identical ToolRows across live events, committed history, and post-run receipt overlays", () => {
    const mkEvt = (seq: number, type: string, data: unknown): AgentEvent =>
      ({ id: `e${seq}`, type, occurredAt: AT, runId: RUN, threadId: THREAD, sequence: seq, data }) as unknown as AgentEvent;

    for (const sample of goldenCases) {
      const call = { toolCallId: "call-1", toolName: sample.toolName };
      const events = [
        mkEvt(1, "tool.call.requested", { ...call, input: sample.input }),
        sample.error
          ? mkEvt(2, "tool.call.failed", { ...call, error: { ...sample.error, retryable: false, phase: "tool" } })
          : mkEvt(2, "tool.call.completed", { ...call, output: sample.output }),
      ];
      const liveRows = finishRun(events.reduce(applyEvent, emptyLiveRun), {
        runId: RUN, threadId: THREAD, status: "completed", text: "", steps: 1, usage: {} as RunResult["usage"],
      });
      const live = liveRows.find((r): r is ToolRow => r.kind === "tool")!;

      const pathField = (sample.input as { path?: unknown }).path;
      const toolRec = {
        toolCallId: "call-1", toolName: sample.toolName, status: sample.error ? "failed" : "completed",
        requestedAt: AT, startedAt: null, finishedAt: null, inputPreview: JSON.stringify(sample.input),
        inputTruncated: false, resultPreview: null, resultTruncated: false, errorPreview: sample.error?.message ?? null, shell: null,
        ...(sample.error?.code === "TOOL_DENIED" ? { errorCode: "TOOL_DENIED" } : {}),
        ...(typeof pathField === "string" && sample.toolName !== "shell_exec" ? { fileInput: { path: pathField } } : {}),
      } as ExecutionToolRecord;
      const runRec = {
        runId: RUN, threadId: THREAD, phase: "primary", status: "completed", startedAt: AT, finishedAt: AT,
        resultTextPreview: null, resultTextTruncated: false, errorPreview: null, tools: [toolRec],
      } as ExecutionRunRecord;
      const part = sample.error
        ? { type: "dynamic-tool", toolName: sample.toolName, toolCallId: "call-1", state: "output-error", input: sample.input, errorText: `${sample.error.code}: ${sample.error.message}` }
        : { type: "dynamic-tool", toolName: sample.toolName, toolCallId: "call-1", state: "output-available", input: sample.input, output: sample.output };
      const savedRows = annotateHistoryTools(rowsFromHistory([{ id: "m1", role: "assistant", parts: [part] }] as unknown as UIMessage[]), [runRec], THREAD);
      const saved = savedRows.find((r): r is ToolRow => r.kind === "tool")!;

      for (const k of Object.keys(sample.golden)) {
        assert.deepEqual((live as unknown as Record<string, unknown>)[k], sample.golden[k]);
        assert.deepEqual((saved as unknown as Record<string, unknown>)[k], sample.golden[k]);
      }
      const strip = (r: ToolRow) => Object.fromEntries(Object.entries(r).filter(([k, v]) => k !== "key" && k !== "historical" && v !== undefined));
      assert.deepEqual(strip(saved), strip(live));
    }
  });

  it("enforces Steer row ordering, receipt safety, Shell buffer isolation, and factual host memory receipts", async () => {
    const evtBase = { id: "e", runId: "r1", threadId: "t1", occurredAt: AT, sequence: 1 };
    const accepted = applyEvent({ rows: [], streaming: "原分析" }, { ...evtBase, type: "run.steer.accepted", data: { id: "s1", text: "只分析" } });
    const applied = applyEvent(accepted, { ...evtBase, sequence: 2, type: "run.steer.applied", data: { id: "s1", messageId: "msg1" } });
    assert.equal(applied.rows.filter((r) => r.kind === "text" && r.role === "user").length, 1);
    assert.equal(withSteerRecords([], [{ id: "s1", runId: "r1", text: "补", receivedAt: AT, status: "not_applied", reason: "cancelled" }])[0]?.kind, "text");

    assert.equal(canReuseReceiptHistory({ runId: "c", status: "completed" }, "c"), true);
    assert.equal(canReuseReceiptHistory({ runId: "c", status: "failed" }, "c"), false);

    const fullFail = rowsFromHistory([{ id: "m1", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "edit_file", toolCallId: "f1", state: "output-available", input: {}, output: { ok: false, error: { code: "WRITE_FAILED", message: "disk" } } }] }]);
    const truncRec: ExecutionToolRecord = {
      toolCallId: "f1", toolName: "edit_file", status: "completed", requestedAt: AT, startedAt: AT, finishedAt: AT,
      inputPreview: "{}", inputTruncated: false, resultPreview: '{"ok":false', resultTruncated: true, errorPreview: null, shell: null,
    };
    assert.equal((overlayExecutionReceipts(fullFail, [truncRec])[0] as ToolRow).status, "failed");
    assert.equal((overlayExecutionReceipts([], [truncRec])[0] as ToolRow).status, "incomplete");
    const recipeOkRec: ExecutionToolRecord = {
      ...truncRec, toolCallId: "rc-ok", toolName: "recipe_run", status: "completed",
      resultPreview: JSON.stringify({ ok: true, exitCode: 0, timedOut: false, cancelled: false, output: "out-line" }),
      resultTruncated: false,
    };
    const recipeTruncRec: ExecutionToolRecord = { ...recipeOkRec, toolCallId: "rc-trunc", resultTruncated: true };
    const nonShellRec: ExecutionToolRecord = { ...recipeOkRec, toolCallId: "ns-1", toolName: "read_file" };
    assert.equal((overlayExecutionReceipts([], [recipeOkRec])[0] as ToolRow).output, "out-line");
    assert.equal((overlayExecutionReceipts([], [recipeTruncRec])[0] as ToolRow).output, undefined);
    assert.equal((overlayExecutionReceipts([], [nonShellRec])[0] as ToolRow).output, undefined);
    assert.equal((rowsFromToolActivity([{ toolCallId: "f1", toolName: "edit_file", status: "failed", summary: "", truncated: true, outcomeUnknown: true }])[0] as ToolRow).status, "unknown");

    const buf = new ShellProgressBuffer();
    buf.apply({ toolCallId: "same", sequence: 1, stream: "stdout", text: "live", truncated: true });
    const multiTurn = rowsFromHistory([
      { id: "u1", role: "user", parts: [{ type: "text", text: "1" }] },
      { id: "a1", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "shell_exec", toolCallId: "same", state: "output-available", input: {}, output: { ok: true, exitCode: 0, timedOut: false, cancelled: false, output: "old" } }] },
      { id: "u2", role: "user", parts: [{ type: "text", text: "2" }] },
      { id: "a2", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "shell_exec", toolCallId: "same", state: "input-available", input: {} }] },
    ]);
    const overlaid = overlayShellProgress(multiTurn, buf);
    assert.equal((overlaid[1] as ToolRow).stdout, undefined);
    assert.equal((overlaid[3] as ToolRow).stdout, "live");
    assert.equal((applyShellProgress({ rows: [overlaid[3]!], streaming: "" }, "same", buf).rows[0] as ToolRow).progressTruncated, true);

    const recipeBuf = new ShellProgressBuffer();
    recipeBuf.apply({ toolCallId: "rc1", sequence: 1, stream: "stdout", text: "recipe-live", truncated: false });
    const recipeTurn = rowsFromHistory([
      { id: "u3", role: "user", parts: [{ type: "text", text: "run recipe" }] },
      { id: "a3", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "recipe_run", toolCallId: "rc1", state: "input-available", input: { id: "build-check" } }] },
    ]);
    assert.equal((overlayShellProgress(recipeTurn, recipeBuf)[1] as ToolRow).stdout, "recipe-live");

    const root = await mkdtemp(join(tmpdir(), "serika-mem-rec-"));
    let bridge: RuntimeBridge | undefined;
    try {
      const ws = join(root, "ws");
      await mkdir(ws);
      await writeFile(join(root, "config.json"), JSON.stringify({ version: 2, authorizedDirectories: [{ path: ws, access: "readwrite" }], modules: { memory: { enabled: true } } }));
      const out = new TeeOutput(() => {});
      const app = await createRuntimeApp({
        directory: join(root, "h"), assistant: { dataDirectory: join(ws, ".runloom"), threadId: "rec", configPath: join(root, "config.json") },
        model: createDemoModel(), modelAlias: "mock", output: out, cwd: root, env: {},
      });
      const ctrl = createAssistantController(app);
      out.attach(ctrl);
      bridge = new RuntimeBridge(app, ctrl, { modelAlias: "mock", temporaryThread: false, temporaryDirectory: false }, out, () => {});
      await app.memoryStore!.writeV7!([{ operation: "add", text: "不加糖", category: "preference", scope: { kind: "user" }, source: { kind: "conversation", threadId: "rec", messageId: "u-src", quote: "不加糖", sentAt: null } }]);
      await app.store.save("rec", [{ id: "u-src", role: "user", parts: [{ type: "text", text: "不加糖" }] }]);
      const page = await bridge.historyPage();
      const annotated = annotateMemoryReceipts(rowsFromHistory(page.messages), page.memoryReceipts ?? [], page.threadId);
      assert.equal(annotated[0]?.kind === "text" && annotated[0].memoryReceipts?.[0]?.text, "已保存");
      await writeFile(join(ws, ".runloom/memory.json"), "{bad");
      assert.match((await bridge.historyPage()).memoryReceiptError ?? "", /暂时无法核实/);
    } finally {
      await bridge?.shutdown();
      await rm(root, { recursive: true, force: true });
    }
  });
});
