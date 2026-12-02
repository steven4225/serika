import { type ToolSet, type UIMessage } from "ai";
import { AgentError, type AfterToolCallInput, type AgentLoopInput } from "@serika/core";
import { abortReason, awaitWithSignal, invocationDeadline, throwIfAborted } from "./abort.js";
import type { ToolRegistry } from "./registries.js";
import {
  toolError, toolPrecheckError, validateToolExecutionDecision,
  type PendingToolCall,
} from "./tool-errors.js";

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === "object" && value !== null && Symbol.asyncIterator in value;
}

export interface ReadBatchEnv<TContext> {
  input: AgentLoopInput<TContext>;
  orderedCalls: readonly PendingToolCall[];
  startIndex: number;
  maxConcurrent: number;
  executableTools: ToolSet;
  tools: ToolRegistry;
  modelMessages: Parameters<NonNullable<ToolSet[string]["execute"]>>[1]["messages"];
  assistantParts: UIMessage["parts"];
  messages: readonly UIMessage[];
  runStart: number;
  isSuperseded(): boolean;
  markSuperseded(): void;
  superseded(call: PendingToolCall): Promise<boolean>;
  failCall(call: PendingToolCall, error: AgentError): Promise<void>;
  runAfterToolCall(build: () => AfterToolCallInput): Promise<{ kind: "feedback"; text: string } | { kind: "stop"; message: string } | undefined>;
}

/**
 * Executes a contiguous slice of auto-approved read-only idempotent calls with
 * bounded concurrency while committing parts, events and afterToolCall in exact call order.
 */
export async function tryExecuteReadBatch<TContext>(
  env: ReadBatchEnv<TContext>,
): Promise<{ handled: false } | { handled: true; nextIndex: number; toolFeedback: string | undefined }> {
  const { input, orderedCalls, startIndex, maxConcurrent, executableTools, tools, modelMessages, assistantParts, messages, runStart } = env;
  const { definition, signal } = input;
  const contextField = input.context !== undefined ? { context: input.context } : {};
  const isCandidate = (candidate: PendingToolCall): boolean => {
    if (!input.beforeToolExecute || maxConcurrent <= 1 || env.isSuperseded() || input.steering?.hasPending()) return false;
    if (!Object.hasOwn(executableTools, candidate.toolName) || candidate.invalid) return false;
    const meta = tools.metadata(candidate.toolName);
    return meta?.risk === "read" && meta.idempotent === true && meta.serial !== true;
  };
  if (startIndex + 1 >= orderedCalls.length || !isCandidate(orderedCalls[startIndex]!) || !isCandidate(orderedCalls[startIndex + 1]!)) {
    return { handled: false };
  }

  const batch: PendingToolCall[] = [];
  let cursor = startIndex;
  let trailingDenied: { call: PendingToolCall; reason: string } | undefined;
  let deferredPrecheckError: { call: PendingToolCall; error: unknown } | undefined;
  while (cursor < orderedCalls.length && isCandidate(orderedCalls[cursor]!)) {
    throwIfAborted(signal);
    const candidate = orderedCalls[cursor]!;
    const steerSignal = input.steering?.signal;
    let decision: unknown;
    try {
      decision = await awaitWithSignal(() => input.beforeToolExecute!({
        toolName: candidate.toolName, toolCallId: candidate.toolCallId, input: structuredClone(candidate.input),
        definition, ...contextField, signal, ...(steerSignal ? { steerSignal } : {}), onlyAutoApprove: true,
      }), steerSignal ? AbortSignal.any([signal, steerSignal]) : signal);
    } catch (error) {
      if (signal.aborted) throw abortReason(signal);
      if (env.isSuperseded() || input.steering?.hasPending()) break;
      if (batch.length > 0) { deferredPrecheckError = { call: candidate, error }; break; }
      if (error instanceof AgentError && error.data.code === "TOOL_PRECHECK_FAILED") throw error;
      throw toolPrecheckError(candidate.toolName, "beforeToolExecute failed", error);
    }
    if (env.isSuperseded() || input.steering?.hasPending()) break;
    const validated = validateToolExecutionDecision(decision, candidate.toolName, { allowApprovalDeferred: true });
    throwIfAborted(signal);
    if (!validated.allow) {
      if (validated.approvalRequired === true) break;
      trailingDenied = { call: candidate, reason: validated.reason };
      cursor += 1;
      break;
    }
    batch.push(candidate);
    cursor += 1;
  }

  if (batch.length === 0 && !trailingDenied) return { handled: false };

  let toolFeedback: string | undefined;
  if (batch.length > 0) {
    type SlotOutcome =
      | { kind: "superseded"; call: PendingToolCall }
      | { kind: "completed"; call: PendingToolCall; output: unknown }
      | { kind: "failed"; call: PendingToolCall; error: AgentError };
    const outcomes = new Array<SlotOutcome>(batch.length);
    let nextSlot = 0;
    let fatalError: unknown;
    await Promise.all(Array.from({ length: Math.min(maxConcurrent, batch.length) }, async () => {
      while (nextSlot < batch.length && !signal.aborted && fatalError === undefined) {
        const slot = nextSlot++;
        const call = batch[slot]!;
        if (env.isSuperseded() || input.steering?.hasPending()) {
          env.markSuperseded();
          outcomes[slot] = { kind: "superseded", call };
          continue;
        }
        await input.emit("tool.call.started", { toolCallId: call.toolCallId, toolName: call.toolName });
        if (signal.aborted || fatalError !== undefined) return;
        if (env.isSuperseded() || input.steering?.hasPending()) {
          env.markSuperseded();
          outcomes[slot] = { kind: "superseded", call };
          continue;
        }
        const registered = executableTools[call.toolName]!;
        const metadata = tools.metadata(call.toolName)!;
        const timeoutMs = metadata.timeoutMs ?? definition.limits.stepTimeoutMs;
        const deadline = invocationDeadline(timeoutMs);
        const toolSignal = AbortSignal.any([signal, deadline.signal]);
        try {
          if (!registered.execute) throw new Error("Registered tool has no execute function");
          const output = await awaitWithSignal(() => registered.execute!(call.input, {
            toolCallId: call.toolCallId, messages: modelMessages, abortSignal: toolSignal, context: input.context ?? {},
          }), toolSignal);
          if (isAsyncIterable(output)) throw new Error("Streaming tool output is not supported");
          outcomes[slot] = { kind: "completed", call, output };
        } catch (error) {
          if (signal.aborted) return;
          if (error instanceof AgentError && error.data.code === "CONTEXT_PREPARE_FAILED") { fatalError ??= error; return; }
          outcomes[slot] = {
            kind: "failed",
            call,
            error: toolError("TOOL_EXECUTION_FAILED", call.toolName,
              deadline.signal.aborted ? `Tool execution timed out after ${timeoutMs}ms: ${call.toolName}` : `Tool execution failed: ${call.toolName}`, error),
          };
        } finally {
          deadline.dispose();
        }
      }
    }));
    throwIfAborted(signal);
    if (fatalError !== undefined) throw fatalError;

    const completedSlots: { call: PendingToolCall; output: unknown; partCount: number }[] = [];
    for (const outcome of outcomes) {
      toolFeedback = undefined;
      if (outcome.kind === "superseded") {
        assistantParts.push({
          type: "dynamic-tool", toolName: outcome.call.toolName, toolCallId: outcome.call.toolCallId,
          state: "output-error", input: outcome.call.input,
          ...(outcome.call.providerMetadata ? { callProviderMetadata: outcome.call.providerMetadata } : {}),
          errorText: "STEER_SUPERSEDED: This proposed call was not dispatched because the user changed direction. Replan; no effect occurred.",
        });
        await input.emit("tool.call.superseded", { toolCallId: outcome.call.toolCallId, toolName: outcome.call.toolName, reason: "steer" });
      } else if (outcome.kind === "failed") {
        await env.failCall(outcome.call, outcome.error);
      } else {
        assistantParts.push({
          type: "dynamic-tool", toolName: outcome.call.toolName, toolCallId: outcome.call.toolCallId,
          state: "output-available", input: outcome.call.input, output: outcome.output,
          ...(outcome.call.providerMetadata ? { callProviderMetadata: outcome.call.providerMetadata } : {}),
        });
        await input.emit("tool.call.completed", { toolCallId: outcome.call.toolCallId, toolName: outcome.call.toolName, output: outcome.output });
        completedSlots.push({ call: outcome.call, output: outcome.output, partCount: assistantParts.length });
      }
    }
    if (input.afterToolCall) {
      let latestFeedbackSlot = -1;
      let latestFeedback: string | undefined;
      for (const item of completedSlots) {
        const pending: UIMessage = { id: "pending-assistant", role: "assistant", parts: assistantParts.slice(0, item.partCount) };
        const decision = await env.runAfterToolCall(() => ({
          toolName: item.call.toolName, toolCallId: item.call.toolCallId, input: structuredClone(item.call.input),
          output: structuredClone(item.output), runMessages: structuredClone([...messages.slice(runStart), pending]),
          definition, ...contextField, signal,
        }));
        if (decision?.kind === "stop") throw new AgentError({ code: "RUN_LIMIT_EXCEEDED", message: decision.message, retryable: false, phase: "runtime" });
        if (decision?.kind === "feedback") { latestFeedbackSlot = item.partCount; latestFeedback = decision.text; }
      }
      if (latestFeedbackSlot === assistantParts.length) toolFeedback = latestFeedback;
    }
  }

  if (trailingDenied) {
    toolFeedback = undefined;
    await env.failCall(trailingDenied.call, toolError("TOOL_DENIED", trailingDenied.call.toolName, trailingDenied.reason));
  }
  if (deferredPrecheckError) {
    const { call, error } = deferredPrecheckError;
    if (await env.superseded(call)) return { handled: true, nextIndex: cursor + 1, toolFeedback: undefined };
    if (error instanceof AgentError && error.data.code === "TOOL_PRECHECK_FAILED") throw error;
    throw toolPrecheckError(call.toolName, "beforeToolExecute failed", error);
  }
  return { handled: true, nextIndex: cursor, toolFeedback };
}
