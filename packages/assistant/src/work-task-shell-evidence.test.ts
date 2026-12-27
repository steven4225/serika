import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExecutionToolRecord } from "./execution-record-store.js";
import { recipeRunInput, resolveToolShellCommand, type TaskShellCommand } from "./work-task-shell-evidence.js";

const AT = "2026-10-04T00:00:00.000Z";
const HASH = "a".repeat(64);
const OTHER_HASH = "b".repeat(64);

function makeTool(overrides: Partial<ExecutionToolRecord> & Pick<ExecutionToolRecord, "toolName">): ExecutionToolRecord {
  return {
    toolCallId: "tc-1",
    status: "completed",
    requestedAt: AT,
    startedAt: AT,
    finishedAt: AT,
    inputPreview: "{}",
    inputTruncated: false,
    resultPreview: "{}",
    resultTruncated: false,
    errorPreview: null,
    shell: { exitCode: 0, timedOut: false, cancelled: false },
    ...overrides,
  };
}

describe("work-task-shell-evidence: recipeRunInput & resolveToolShellCommand", () => {
  it("parses valid pinned recipe_run inputs and rejects malformed, truncated, or forged inputs", () => {
    const valid = makeTool({
      toolName: "recipe_run",
      inputPreview: JSON.stringify({ id: "check-unit", expectedHash: HASH }),
    });
    assert.deepEqual(recipeRunInput(valid), { id: "check-unit", expectedHash: HASH });

    const invalidCases: ExecutionToolRecord[] = [
      makeTool({ toolName: "shell_exec", inputPreview: JSON.stringify({ id: "check-unit", expectedHash: HASH }) }),
      makeTool({ toolName: "recipe_run", inputTruncated: true, inputPreview: JSON.stringify({ id: "check-unit", expectedHash: HASH }) }),
      makeTool({ toolName: "recipe_run", inputPreview: "{not-json" }),
      makeTool({ toolName: "recipe_run", inputPreview: JSON.stringify(["check-unit", HASH]) }),
      makeTool({ toolName: "recipe_run", inputPreview: JSON.stringify(null) }),
      makeTool({ toolName: "recipe_run", inputPreview: JSON.stringify({ id: "check-unit", expectedHash: HASH, command: "echo pwn" }) }),
      makeTool({ toolName: "recipe_run", inputPreview: JSON.stringify({ id: "check-unit" }) }),
      makeTool({ toolName: "recipe_run", inputPreview: JSON.stringify({ id: "CheckUnit", expectedHash: HASH }) }),
      makeTool({ toolName: "recipe_run", inputPreview: JSON.stringify({ id: "1-bad", expectedHash: HASH }) }),
      makeTool({ toolName: "recipe_run", inputPreview: JSON.stringify({ id: "a".repeat(49), expectedHash: HASH }) }),
      makeTool({ toolName: "recipe_run", inputPreview: JSON.stringify({ id: "check-unit", expectedHash: "a".repeat(63) }) }),
      makeTool({ toolName: "recipe_run", inputPreview: JSON.stringify({ id: "check-unit", expectedHash: "A".repeat(64) }) }),
      makeTool({ toolName: "recipe_run", inputPreview: JSON.stringify({ id: "check-unit", expectedHash: "z".repeat(64) }) }),
    ];
    for (const bad of invalidCases) {
      assert.equal(recipeRunInput(bad), null, `${bad.toolName}:${bad.inputPreview}:trunc=${bad.inputTruncated}`);
    }
  });

  it("resolves shell_exec directly and pinned recipe_run only when id and expectedHash match", async () => {
    const pinned = new Map<string, TaskShellCommand>([
      [`check-unit:${HASH}`, { command: "node --test", cwd: "packages/assistant" }],
    ]);
    const resolver = async (input: { id: string; expectedHash: string }) =>
      pinned.get(`${input.id}:${input.expectedHash}`) ?? null;

    const shellDefaultCwd = makeTool({ toolName: "shell_exec", inputPreview: JSON.stringify({ command: "pnpm check" }) });
    assert.deepEqual(await resolveToolShellCommand(shellDefaultCwd, resolver), { command: "pnpm check", cwd: "." });

    const shellTrunc = makeTool({ toolName: "shell_exec", inputTruncated: true, inputPreview: JSON.stringify({ command: "pnpm check" }) });
    assert.equal(await resolveToolShellCommand(shellTrunc, resolver), null);

    const terminal = makeTool({ toolName: "terminal_exec", inputPreview: JSON.stringify({ command: "pnpm check" }) });
    assert.equal(await resolveToolShellCommand(terminal, resolver), null);

    const validRecipe = makeTool({
      toolName: "recipe_run",
      inputPreview: JSON.stringify({ id: "check-unit", expectedHash: HASH }),
    });
    assert.deepEqual(await resolveToolShellCommand(validRecipe, resolver), { command: "node --test", cwd: "packages/assistant" });
    assert.equal(await resolveToolShellCommand(validRecipe), null);

    const badHash = makeTool({
      toolName: "recipe_run",
      inputPreview: JSON.stringify({ id: "check-unit", expectedHash: OTHER_HASH }),
    });
    assert.equal(await resolveToolShellCommand(badHash, resolver), null);

    const wrongId = makeTool({
      toolName: "recipe_run",
      inputPreview: JSON.stringify({ id: "other-recipe", expectedHash: HASH }),
    });
    assert.equal(await resolveToolShellCommand(wrongId, resolver), null);

    const throwingResolver = async () => { throw new Error("catalog corrupt"); };
    assert.equal(await resolveToolShellCommand(validRecipe, throwingResolver), null);

    const emptyCommandResolver = async () => ({ command: "", cwd: "." });
    assert.equal(await resolveToolShellCommand(validRecipe, emptyCommandResolver), null);

    const emptyCwdResolver = async () => ({ command: "node --test", cwd: "" });
    assert.equal(await resolveToolShellCommand(validRecipe, emptyCwdResolver), null);
  });
});
