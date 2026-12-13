import { asSchema, convertToModelMessages, stepCountIs, streamText, type LanguageModelUsage, type ProviderMetadata, type UIMessage } from "ai";
import { AgentError, type AfterToolCallInput, type AgentLoop, type AgentLoopInput, type LoopOutcome, type TokenUsage } from "@serika/core";
import { abortReason, awaitWithSignal, invocationDeadline, modelStreamWithSignal, sleepWithSignal, throwIfAborted } from "./abort.js";
import { isStartedModelOutput, modelFailureError, reportedContextOverflow, validateStepOutcome } from "./model-errors.js";
import { isAsyncIterable, STEER_SUPERSEDED_TEXT, tryExecuteReadBatch } from "./read-batch.js";
import type { ModelRegistry, ToolRegistry } from "./registries.js";
import { normalizeTokenUsage, sumTokenUsage } from "./token-usage.js";
import {
  invalidInputHint, toolError, toolOutcomeUnknown, toolPrecheckError, toolResultError, validateToolExecutionDecision,
  type PendingToolCall,
} from "./tool-errors.js";

export const DEFAULT_MAX_CONCURRENT_READ_TOOLS = 4;

export interface AiSdkAgentLoopOptions {
  models: ModelRegistry;
  tools: ToolRegistry;
  modelRetryDelaysMs?: readonly number[];
  modelRetryDisabledAgentIds?: readonly string[];
  maxConcurrentReadTools?: number;
}

const COMPLETION_STOP_REASONS = new Set(["delivered", "needs_confirmation", "needs_information", "budget_exhausted", "needs_review"]);

function contextPrepareFailed(message: string, cause?: unknown): AgentError {
  return new AgentError({ code: "CONTEXT_PREPARE_FAILED", message, retryable: false, phase: "runtime" }, { cause });
}

type ToolUiPart = Extract<UIMessage["parts"][number], { toolCallId: string }>;

function isToolUiPart(part: UIMessage["parts"][number]): part is ToolUiPart {
  return typeof part === "object" && part !== null && "toolCallId" in part && typeof part.toolCallId === "string";
}

function isCompleteToolUiPart(part: ToolUiPart): boolean {
  const state = "state" in part && typeof part.state === "string" ? part.state : undefined;
  if (state === "output-available" || state === "output-error" || state === "output-denied") return true;
  if (state === "approval-responded") {
    return ("approval" in part ? (part as { approval?: { approved?: unknown } }).approval : undefined)?.approved === false;
  }
  return false;
}

function uniqueProviderToolCallId(original: string, reserved: Set<string>): string {
  const base = original.replace(/[^A-Za-z0-9_-]/g, "_") || "call";
  for (let n = 2; ; n += 1) {
    const suffix = `_d${n}`;
    const candidate = `${base.slice(0, Math.max(1, 40 - suffix.length))}${suffix}`;
    if (!reserved.has(candidate)) {
      reserved.add(candidate);
      return candidate;
    }
  }
}

export function projectToolCallSequence(messages: readonly UIMessage[]): UIMessage[] {
  const reserved = new Set<string>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.parts) {
      if (isToolUiPart(part) && isCompleteToolUiPart(part)) reserved.add(part.toolCallId);
    }
  }
  const seen = new Set<string>();
  const projected: UIMessage[] = [];
  for (const message of messages) {
    if (message.role !== "assistant") { projected.push(message); continue; }
    let changed = false;
    const parts: UIMessage["parts"] = [];
    for (const part of message.parts) {
      if (!isToolUiPart(part)) { parts.push(part); continue; }
      if (!isCompleteToolUiPart(part)) { changed = true; continue; }
      if (!seen.has(part.toolCallId)) { seen.add(part.toolCallId); parts.push(part); continue; }
      changed = true;
      parts.push({ ...part, toolCallId: uniqueProviderToolCallId(part.toolCallId, reserved) });
    }
    if (changed && parts.every((p) => p.type === "step-start")) continue;
    projected.push(changed ? { ...message, parts } : message);
  }
  return projected;
}

export function projectActiveTurnReasoning(messages: readonly UIMessage[]): UIMessage[] {
  let lastUserIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === "user") { lastUserIndex = i; break; }
  }
  return messages.map((message, index) => {
    if (index >= lastUserIndex || message.role !== "assistant" || !message.parts.some((p) => p.type === "reasoning")) return message;
    const parts = message.parts.filter((p) => p.type !== "reasoning");
    return { ...message, parts: parts.length > 0 ? parts : [{ type: "text", text: "" }] };
  });
}

export class AiSdkAgentLoop implements AgentLoop {
  readonly #models: ModelRegistry;
  readonly #tools: ToolRegistry;
  readonly #modelRetryDelaysMs: readonly number[];
  readonly #modelRetryDisabledAgentIds: ReadonlySet<string>;
  readonly #maxConcurrentReadTools: number;

  constructor(options: AiSdkAgentLoopOptions) {
    this.#models = options.models;
    this.#tools = options.tools;
    this.#modelRetryDisabledAgentIds = new Set(options.modelRetryDisabledAgentIds ?? []);
    this.#modelRetryDelaysMs = options.modelRetryDelaysMs ? [...options.modelRetryDelaysMs] : [];
    const concurrency = options.maxConcurrentReadTools ?? DEFAULT_MAX_CONCURRENT_READ_TOOLS;
    if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error("maxConcurrentReadTools must be a positive safe integer");
    this.#maxConcurrentReadTools = concurrency;
  }

  async execute<TContext>(input: AgentLoopInput<TContext>): Promise<LoopOutcome> {
    const { definition, signal } = input;
    const model = this.#models.resolve(definition.model);
    const messages = structuredClone(input.messages);
    const runStart = messages.length;
    const contextField = input.context !== undefined ? { context: input.context } : {};
    let steps = 0;
    let totalUsage: TokenUsage = {};
    let corrections = 0;
    let toolFeedback: string | undefined;

    while (steps < definition.limits.maxSteps) {
      if (input.steering?.hasPending()) {
        const requests = await input.steering.drain();
        throwIfAborted(signal);
        if (requests.length > 0) toolFeedback = undefined;
        for (const req of requests) {
          const messageId = input.generateId();
          messages.push({ id: messageId, role: "user", metadata: { source: "steer", memoryConsolidation: "exclude" }, parts: [{ type: "text", text: req.text }] });
          await input.steering.applied(req, messageId);
        }
      }
      steps += 1;
      await input.emit("step.started", { stepNumber: steps });
      throwIfAborted(signal);

      const modelInput = await this.#prepareContext(input, messages);
      const executableTools = this.#tools.resolve(definition.tools);
      const modelTools = this.#tools.definitions(definition.tools);
      const toModelMsgs = (msgs: readonly UIMessage[]) =>
        convertToModelMessages(projectToolCallSequence(projectActiveTurnReasoning(msgs)), { tools: modelTools });
      let modelMessages = await toModelMsgs(modelInput);
      const instructions = toolFeedback === undefined ? definition.instructions : `${definition.instructions}\n\n${toolFeedback}`;
      toolFeedback = undefined;
      throwIfAborted(signal);

      let pendingCalls: PendingToolCall[] = [];
      let stepReasoning: Extract<UIMessage["parts"][number], { type: "reasoning" }>[] = [];
      let stepText = "";
      let stepUsage!: TokenUsage;
      let finishReason!: string;
      let contextRetried = false;

      for (let attempt = 0; ; attempt += 1) {
        throwIfAborted(signal);
        const timeoutMs = definition.limits.modelIdleTimeoutMs ?? definition.limits.stepTimeoutMs;
        const deadline = invocationDeadline(timeoutMs);
        const stepSignal = AbortSignal.any([signal, deadline.signal]);
        const attemptCalls: PendingToolCall[] = [];
        type ReasoningBlock = { text: string; providerMetadata?: ProviderMetadata | undefined };
        const attemptReasoning: ReasoningBlock[] = [];
        const activeReasoning = new Map<string, ReasoningBlock>();
        let attemptText = "";
        let attemptHasOutput = false;
        try {
          const result = streamText({
            model, instructions, messages: modelMessages, tools: modelTools, stopWhen: stepCountIs(1), maxRetries: 0,
            abortSignal: stepSignal, telemetry: { isEnabled: false },
            ...(definition.limits.maxOutputTokens !== undefined ? { maxOutputTokens: definition.limits.maxOutputTokens } : {}),
          });
          for await (const part of modelStreamWithSignal(result.stream, stepSignal)) {
            if (
              definition.limits.modelIdleTimeoutMs !== undefined &&
              (((part.type === "text-delta" || part.type === "reasoning-delta") && part.text.length > 0) ||
                (part.type === "tool-input-delta" && part.delta.length > 0) || part.type === "tool-call")
            ) deadline.refresh();
            if (part.type === "text-delta") {
              attemptHasOutput = true;
              attemptText += part.text;
              await input.emit("message.delta", { text: part.text });
            } else if (part.type === "reasoning-start") {
              const block: ReasoningBlock = { text: "", ...(part.providerMetadata ? { providerMetadata: part.providerMetadata } : {}) };
              attemptReasoning.push(block);
              activeReasoning.set(part.id, block);
            } else if (part.type === "reasoning-delta") {
              if (part.text.length > 0 || part.providerMetadata !== undefined) attemptHasOutput = true;
              let block = activeReasoning.get(part.id);
              if (!block) { block = { text: "" }; attemptReasoning.push(block); activeReasoning.set(part.id, block); }
              block.text += part.text;
              if (part.providerMetadata !== undefined) block.providerMetadata = part.providerMetadata;
            } else if (part.type === "reasoning-end") {
              const block = activeReasoning.get(part.id);
              if (block && part.providerMetadata !== undefined) block.providerMetadata = part.providerMetadata;
              activeReasoning.delete(part.id);
            } else if (part.type === "tool-call") {
              attemptHasOutput = true;
              attemptCalls.push({
                toolCallId: part.toolCallId, toolName: part.toolName, input: part.input, invalid: part.invalid === true,
                ...(part.invalid === true ? { validationError: part.error } : {}),
                ...(part.providerMetadata ? { providerMetadata: part.providerMetadata } : {}),
              });
              await input.emit("tool.call.requested", { toolCallId: part.toolCallId, toolName: part.toolName, input: part.input });
            } else if (part.type === "abort") {
              throw new DOMException(part.reason ?? "Model stream aborted", "AbortError");
            } else if (part.type === "error") {
              throw part.error;
            } else if (isStartedModelOutput(part.type)) {
              attemptHasOutput = true;
            }
            throwIfAborted(signal);
          }
          stepUsage = normalizeTokenUsage((await awaitWithSignal(() => result.usage, stepSignal)) as LanguageModelUsage);
          finishReason = await awaitWithSignal(() => result.finishReason, stepSignal);
          pendingCalls = attemptCalls;
          stepReasoning = attemptReasoning
            .filter((b) => b.text.length > 0 || b.providerMetadata !== undefined)
            .map((b) => ({ type: "reasoning" as const, text: b.text, ...(b.providerMetadata ? { providerMetadata: b.providerMetadata } : {}) }));
          stepText = attemptText;
          break;
        } catch (error) {
          if (signal.aborted) throw abortReason(signal);
          const overflow = !attemptHasOutput && !contextRetried && input.prepareModelContext ? reportedContextOverflow(error) : undefined;
          if (overflow) {
            contextRetried = true;
            modelMessages = await toModelMsgs(await this.#prepareContext(input, messages, overflow));
            continue;
          }
          const failure = modelFailureError(error, {
            signal: deadline.signal, timeoutMs, mode: definition.limits.modelIdleTimeoutMs === undefined ? "step" : "idle",
          });
          const canRetry = !this.#modelRetryDisabledAgentIds.has(definition.id) && !attemptHasOutput && failure.data.retryable && attempt < this.#modelRetryDelaysMs.length;
          if (!canRetry) throw failure;
          const delayMs = this.#modelRetryDelaysMs[attempt]!;
          await input.emit("model.retry.scheduled", {
            stepNumber: steps, nextAttempt: attempt + 2, maxAttempts: this.#modelRetryDelaysMs.length + 1, delayMs, error: failure.data,
          });
          await sleepWithSignal(delayMs, signal);
        } finally {
          deadline.dispose();
        }
      }

      totalUsage = sumTokenUsage(steps === 1 ? undefined : totalUsage, stepUsage);
      await input.emit("step.completed", { stepNumber: steps, finishReason, usage: stepUsage });
      await input.emit("usage.updated", { usage: totalUsage });
      throwIfAborted(signal);
      validateStepOutcome(finishReason, pendingCalls.length);

      const assistantParts: UIMessage["parts"] = [...stepReasoning];
      if (stepText.length > 0) assistantParts.push({ type: "text", text: stepText });

      let supersededBatch = false;
      const superseded = async (call: PendingToolCall): Promise<boolean> => {
        if (!supersededBatch && !input.steering?.hasPending()) return false;
        supersededBatch = true;
        assistantParts.push({
          type: "dynamic-tool", toolName: call.toolName, toolCallId: call.toolCallId, state: "output-error", input: call.input,
          ...(call.providerMetadata ? { callProviderMetadata: call.providerMetadata } : {}), errorText: STEER_SUPERSEDED_TEXT,
        });
        await input.emit("tool.call.superseded", { toolCallId: call.toolCallId, toolName: call.toolName, reason: "steer" });
        return true;
      };
      const failCall = async (call: PendingToolCall, error: AgentError) => {
        assistantParts.push(toolResultError(call, error.data));
        await input.emit("tool.call.failed", { toolCallId: call.toolCallId, toolName: call.toolName, error: error.data });
      };

      const orderedCalls = [...pendingCalls].sort(
        (a, b) => (this.#tools.metadata(a.toolName)?.batchRank ?? 0) - (this.#tools.metadata(b.toolName)?.batchRank ?? 0),
      );
      let callIndex = 0;
      while (callIndex < orderedCalls.length) {
        const batched = await tryExecuteReadBatch({
          input, orderedCalls, startIndex: callIndex, maxConcurrent: this.#maxConcurrentReadTools,
          executableTools, tools: this.#tools, modelMessages, assistantParts, messages, runStart,
          isSuperseded: () => supersededBatch, markSuperseded: () => { supersededBatch = true; },
          superseded, failCall, runAfterToolCall: (build) => this.#afterToolCall(input, build),
        });
        if (batched.handled) { toolFeedback = batched.toolFeedback; callIndex = batched.nextIndex; continue; }

        const call = orderedCalls[callIndex++]!;
        throwIfAborted(signal);
        toolFeedback = undefined;
        if (await superseded(call)) continue;

        const registered = Object.hasOwn(executableTools, call.toolName) ? executableTools[call.toolName] : undefined;
        if (!registered) {
          const fb = definition.unavailableToolFeedback;
          if (fb && Object.hasOwn(fb, call.toolName)) {
            await failCall(call, new AgentError({ code: "TOOL_SOFT_REJECTED", message: fb[call.toolName]!, retryable: false, phase: "tool" }));
            continue;
          }
          throw new AgentError({ code: "TOOL_NOT_FOUND", message: `Tool is not registered: ${call.toolName}`, retryable: false, phase: "tool" });
        }

        if (call.invalid) {
          const schema = await asSchema(registered.inputSchema).jsonSchema;
          const hint = invalidInputHint(call, Object.keys(schema.properties ?? {}));
          await failCall(call, toolError("TOOL_INVALID_INPUT", call.toolName, `Tool input is invalid: ${call.toolName}. ${hint} No tool was executed.`));
          continue;
        }

        if (input.beforeToolExecute) {
          const hookInput = structuredClone(call.input);
          const steerSignal = input.steering?.signal;
          let decision: unknown;
          try {
            decision = await awaitWithSignal(
              () => input.beforeToolExecute!({
                toolName: call.toolName, toolCallId: call.toolCallId, input: hookInput, definition, ...contextField, signal,
                ...(steerSignal ? { steerSignal } : {}),
              }),
              steerSignal ? AbortSignal.any([signal, steerSignal]) : signal,
            );
          } catch (error) {
            if (signal.aborted) throw abortReason(signal);
            if (await superseded(call)) continue;
            if (error instanceof AgentError && error.data.code === "TOOL_PRECHECK_FAILED") throw error;
            throw toolPrecheckError(call.toolName, "beforeToolExecute failed", error);
          }
          if (await superseded(call)) continue;
          const validated = validateToolExecutionDecision(decision, call.toolName);
          throwIfAborted(signal);
          if (!validated.allow) {
            await failCall(call, toolError("TOOL_DENIED", call.toolName, validated.reason));
            continue;
          }
        }

        await input.emit("tool.call.started", { toolCallId: call.toolCallId, toolName: call.toolName });
        throwIfAborted(signal);
        if (await superseded(call)) continue;
        throwIfAborted(signal);

        const metadata = this.#tools.metadata(call.toolName);
        const timeoutMs = metadata?.timeoutMs ?? definition.limits.stepTimeoutMs;
        const deadline = invocationDeadline(timeoutMs);
        const toolSignal = AbortSignal.any([signal, deadline.signal]);
        let dispatched = false;
        let completed: { output: unknown } | undefined;
        try {
          if (!registered.execute) throw new Error("Registered tool has no execute function");
          const output = await awaitWithSignal(() => {
            dispatched = true;
            return registered.execute!(call.input, { toolCallId: call.toolCallId, messages: modelMessages, abortSignal: toolSignal, context: input.context ?? {} });
          }, toolSignal);
          if (isAsyncIterable(output)) throw new Error("Streaming tool output is not supported");
          completed = { output };
        } catch (error) {
          if (signal.aborted && (!dispatched || metadata?.idempotent)) throw abortReason(signal);
          if (error instanceof AgentError && error.data.code === "CONTEXT_PREPARE_FAILED") throw error;
          const timedOut = deadline.signal.aborted;
          if (!metadata?.idempotent) {
            const unknown = toolOutcomeUnknown(
              call.toolName,
              timedOut ? `execution timed out after ${timeoutMs}ms`
                : signal.aborted ? "execution was interrupted before a result was confirmed"
                : "execution failed before a result was confirmed",
              error,
            );
            await failCall(call, unknown);
            messages.push({ id: input.generateId(), role: "assistant", parts: assistantParts });
            return { text: stepText, messages, steps, usage: totalUsage, stopReason: "failed" as const, error: unknown.data };
          }
          const msg = timedOut ? `Tool execution timed out after ${timeoutMs}ms: ${call.toolName}` : `Tool execution failed: ${call.toolName}`;
          await failCall(call, toolError("TOOL_EXECUTION_FAILED", call.toolName, msg, error));
        } finally {
          deadline.dispose();
        }
        if (completed) {
          assistantParts.push({
            type: "dynamic-tool", toolName: call.toolName, toolCallId: call.toolCallId, state: "output-available",
            input: call.input, output: completed.output, ...(call.providerMetadata ? { callProviderMetadata: call.providerMetadata } : {}),
          });
          await input.emit("tool.call.completed", { toolCallId: call.toolCallId, toolName: call.toolName, output: completed.output });
        }
        throwIfAborted(signal);
        if (completed && input.afterToolCall) {
          const pending: UIMessage = { id: "pending-assistant", role: "assistant", parts: assistantParts };
          const { output } = completed;
          const decision = await this.#afterToolCall(input, () => ({
            toolName: call.toolName, toolCallId: call.toolCallId, input: structuredClone(call.input),
            output: structuredClone(output), runMessages: structuredClone([...messages.slice(runStart), pending]),
            definition, ...contextField, signal,
          }));
          if (decision?.kind === "stop") throw new AgentError({ code: "RUN_LIMIT_EXCEEDED", message: decision.message, retryable: false, phase: "runtime" });
          if (decision?.kind === "feedback") toolFeedback = decision.text;
        }
      }

      throwIfAborted(signal);
      messages.push({ id: input.generateId(), role: "assistant", parts: assistantParts });
      if (pendingCalls.length > 0) continue;

      if (input.steering?.hasPending() && steps < definition.limits.maxSteps) continue;
      const decision = input.beforeRunFinish
        ? await awaitWithSignal(() => input.beforeRunFinish!({
            messages: structuredClone(messages), definition, context: input.context,
            signal, text: stepText, steps, remainingSteps: definition.limits.maxSteps - steps, corrections,
          }), signal)
        : undefined;
      throwIfAborted(signal);
      if (input.steering?.hasPending() && steps < definition.limits.maxSteps) continue;
      if (
        decision !== undefined &&
        (!decision || (decision.kind !== "continue" && decision.kind !== "stop") || (decision.kind === "stop" && !COMPLETION_STOP_REASONS.has(decision.reason)))
      ) {
        throw new AgentError({ code: "INTERNAL", message: "Completion decision is invalid", retryable: false, phase: "runtime" });
      }
      if (decision?.kind === "continue" && steps < definition.limits.maxSteps) {
        if (typeof decision.feedback !== "string" || !decision.feedback.trim() || decision.feedback.length > 8192) {
          throw new AgentError({ code: "INTERNAL", message: "Completion feedback is invalid", retryable: false, phase: "runtime" });
        }
        corrections += 1;
        await input.emit("run.completion.checked", { decision: "continue", corrections });
        messages.push({
          id: input.generateId(), role: "assistant", metadata: { source: "completion-check" },
          parts: [{ type: "text", text: `Program completion check (not user facts or tool permission):\n${decision.feedback}` }],
        });
        continue;
      }
      if (input.steering && !input.steering.sealIfEmpty()) {
        if (steps < definition.limits.maxSteps) continue;
        await input.steering.close("budget_exhausted");
      }
      const reason = decision?.kind === "stop" ? decision.reason : ("budget_exhausted" as const);
      if (decision !== undefined) await input.emit("run.completion.checked", { decision: "stop", reason, corrections });
      return {
        text: stepText, messages, steps, usage: totalUsage, stopReason: "completed" as const,
        ...(decision === undefined ? {} : { completion: { reason, corrections } }),
      };
    }

    await input.steering?.close("budget_exhausted");
    throw new AgentError({ code: "RUN_LIMIT_EXCEEDED", message: `Run exceeded ${definition.limits.maxSteps} model steps`, retryable: false, phase: "runtime" });
  }

  async #prepareContext<TContext>(input: AgentLoopInput<TContext>, messages: UIMessage[], contextOverflow?: { inputTokens: number }): Promise<UIMessage[]> {
    if (!input.prepareModelContext) return messages;
    const hookMessages = structuredClone(messages);
    let prepared: unknown;
    try {
      prepared = await awaitWithSignal(
        () => input.prepareModelContext!({
          messages: hookMessages, definition: input.definition, ...(contextOverflow ? { contextOverflow } : {}),
          ...(input.context !== undefined ? { context: input.context } : {}), signal: input.signal,
        }),
        input.signal,
      );
    } catch (error) {
      if (input.signal.aborted) throw abortReason(input.signal);
      if (error instanceof AgentError && error.data.code === "CONTEXT_PREPARE_FAILED") throw error;
      throw contextPrepareFailed("Failed to prepare model context", error);
    }
    if (!Array.isArray(prepared)) throw contextPrepareFailed("Model context preparation must return UIMessage[]");
    return prepared as UIMessage[];
  }

  async #afterToolCall<TContext>(input: AgentLoopInput<TContext>, build: () => AfterToolCallInput) {
    let hookInput: AfterToolCallInput;
    try { hookInput = build(); } catch { return undefined; }
    let decision: unknown;
    try {
      decision = await awaitWithSignal(() => input.afterToolCall!(hookInput), input.signal);
    } catch (error) {
      if (input.signal.aborted) throw abortReason(input.signal);
      throw new AgentError({ code: "INTERNAL", message: "afterToolCall hook failed", retryable: false, phase: "runtime" }, { cause: error });
    }
    throwIfAborted(input.signal);
    if (decision === undefined) return undefined;
    const value = decision as { kind?: unknown; text?: unknown; message?: unknown };
    if (value?.kind === "feedback" && typeof value.text === "string" && value.text.trim()) return { kind: "feedback" as const, text: value.text };
    if (value?.kind === "stop" && typeof value.message === "string" && value.message.trim()) return { kind: "stop" as const, message: value.message };
    throw new AgentError({ code: "INTERNAL", message: "afterToolCall decision is invalid", retryable: false, phase: "runtime" });
  }
}
