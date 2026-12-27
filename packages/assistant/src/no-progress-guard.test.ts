import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { DynamicToolUIPart, UIMessage } from "ai";
import { createNoProgressGuard, type NoProgressToolInfo } from "./no-progress-guard.js";

const toolInfo = (name: string): NoProgressToolInfo | undefined => {
  if (name === "write_file") return { risk: "write", idempotent: false };
  if (name === "web_fetch" || name === "read_file" || name === "list_directory" || name === "search_files" || name === "web_search") {
    return { risk: "read", idempotent: true };
  }
  return undefined;
};

const errorPart = (toolCallId: string, toolName: string, input: unknown, errorText: string): DynamicToolUIPart => ({
  type: "dynamic-tool", toolCallId, toolName, state: "output-error", input, errorText,
});

const okPart = (toolCallId: string, toolName: string, input: unknown, output: unknown): DynamicToolUIPart => ({
  type: "dynamic-tool", toolCallId, toolName, state: "output-available", input, output,
});

const asst = (id: string, ...parts: DynamicToolUIPart[]): UIMessage => ({ id, role: "assistant", parts });
const user = (id: string, text: string): UIMessage => ({ id, role: "user", parts: [{ type: "text", text }] });

const guard = createNoProgressGuard(toolInfo);
const run = async (toolName: string, runMessages: UIMessage[]) =>
  await guard({ toolName, toolCallId: "last", input: {}, output: undefined, runMessages, signal: new AbortController().signal } as never);

describe("createNoProgressGuard repeated error-loop detection", () => {
  it("warns on the 2nd identical read error and stops on the 3rd, ignoring input key order", async () => {
    const e1 = errorPart("c1", "read_file", { path: "a.txt", limit: 10 }, "ENOENT: no such file");
    const e2 = errorPart("c2", "read_file", { limit: 10, path: "a.txt" }, "ENOENT: no such file");
    const e3 = errorPart("c3", "read_file", { path: "a.txt", limit: 10 }, "ENOENT: no such file");

    assert.equal(await run("read_file", [user("u", "go"), asst("a1", e1)]), undefined);
    const second = await run("read_file", [user("u", "go"), asst("a1", e1), asst("a2", e2)]);
    assert.equal(second?.kind, "feedback");
    if (second?.kind === "feedback") assert.match(second.text, /NO_PROGRESS/);

    const third = await run("read_file", [user("u", "go"), asst("a1", e1), asst("a2", e2), asst("a3", e3)]);
    assert.equal(third?.kind, "stop");
  });

  it("detects 2-step ABAB repeated error cycles (feedback on 2nd cycle, stop on 3rd)", async () => {
    const pair = (n: number) => [
      asst(`a-${n}`, errorPart(`f-${n}`, "web_fetch", { url: "https://example.invalid" }, "HTTP 500")),
      asst(`b-${n}`, errorPart(`r-${n}`, "read_file", { path: "x" }, "ENOENT")),
    ];
    const msgs1 = [user("u", "go"), ...pair(1), ...pair(2)];
    const r2 = await run("read_file", msgs1);
    assert.equal(r2?.kind, "feedback");
    if (r2?.kind === "feedback") assert.match(r2.text, /两步循环/);

    const r3 = await run("read_file", [...msgs1, ...pair(3)]);
    assert.equal(r3?.kind, "stop");
    if (r3?.kind === "stop") assert.match(r3.message, /两步循环/);
  });

  it("breaks chain on different errorText, write/non-idempotent tools, user steer, or output vs error", async () => {
    const base = errorPart("c1", "read_file", { path: "a.txt" }, "ENOENT");
    const same = errorPart("c2", "read_file", { path: "a.txt" }, "ENOENT");

    // Different errorText
    assert.equal(await run("read_file", [user("u", "go"), asst("a1", base), asst("a2", errorPart("c2", "read_file", { path: "a.txt" }, "EACCES"))]), undefined);

    // Non-guarded write tool error breaks continuity
    assert.equal(await run("read_file", [user("u", "go"), asst("a1", base), asst("a2", errorPart("w1", "write_file", { path: "a.txt" }, "EACCES")), asst("a3", same)]), undefined);
    assert.equal(await run("write_file", [user("u", "go"), asst("w1", errorPart("w1", "write_file", { path: "a.txt" }, "EACCES")), asst("w2", errorPart("w2", "write_file", { path: "a.txt" }, "EACCES"))]), undefined);

    // Guarded tool without read+idempotent metadata does not trigger
    const nonIdempotent = createNoProgressGuard(() => ({ risk: "read", idempotent: false }));
    assert.equal(await nonIdempotent({ toolName: "read_file", toolCallId: "c2", input: {}, output: undefined, runMessages: [user("u", "go"), asst("a1", base), asst("a2", same)], signal: new AbortController().signal } as never), undefined);

    // User steer message breaks continuity
    assert.equal(await run("read_file", [user("u1", "go"), asst("a1", base), user("u2", "try again"), asst("a2", same)]), undefined);

    // Same tool+input success vs error never collide
    assert.equal(await run("read_file", [user("u", "go"), asst("a1", okPart("c1", "read_file", { path: "a.txt" }, "ENOENT")), asst("a2", same)]), undefined);
  });

  it("breaks chain on user denial, unapproved, cancellation, abort, and Chinese equivalents", async () => {
    for (const errorText of [
      "TOOL_DENIED: no",
      "Permission denied",
      "Action not approved by user",
      "Request cancelled",
      "Request canceled",
      "Operation aborted",
      "AbortError: signal aborted",
      "用户拒绝执行",
      "操作已取消",
    ]) {
      const msgs = [
        user("u", "go"),
        asst("a1", errorPart("c1", "read_file", { path: "a.txt" }, errorText)),
        asst("a2", errorPart("c2", "read_file", { path: "a.txt" }, errorText)),
        asst("a3", errorPart("c3", "read_file", { path: "a.txt" }, errorText)),
      ];
      assert.equal(await run("read_file", msgs), undefined, `expected no trigger for: ${errorText}`);
    }
  });

  it("safely skips circular/unserializable input without throwing", async () => {
    const circular: Record<string, unknown> = { path: "a.txt" };
    circular.self = circular;
    const msgs = [
      user("u", "go"),
      asst("a1", errorPart("c1", "read_file", circular, "ENOENT")),
      asst("a2", errorPart("c2", "read_file", circular, "ENOENT")),
    ];
    assert.equal(await run("read_file", msgs), undefined);

    const withNaN = errorPart("c1", "read_file", { offset: Number.NaN }, "ENOENT");
    assert.equal(await run("read_file", [user("u", "go"), asst("a1", withNaN), asst("a2", withNaN)]), undefined);
  });

  it("does not trigger feedback or stop on repeated Chinese 未批准 errors", async () => {
    for (const errorText of ["操作未批准", "未批准读取该文件", "工具调用未批准，请确认"]) {
      const msgs = [
        user("u", "go"),
        asst("a1", errorPart("c1", "read_file", { path: "a.txt" }, errorText)),
        asst("a2", errorPart("c2", "read_file", { path: "a.txt" }, errorText)),
        asst("a3", errorPart("c3", "read_file", { path: "a.txt" }, errorText)),
      ];
      assert.equal(await run("read_file", msgs), undefined, `expected no trigger for: ${errorText}`);
    }
  });
});
