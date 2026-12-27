import { generateText, type LanguageModel } from "ai";
import { availableInputTokens, type ContextBudgetConfig } from "./context-budget.js";
import { DREAMING_REFLECTION_INSTRUCTIONS, type DreamingResult, type DreamingService } from "./dreaming.js";

const DREAMING_CALL_TIMEOUT_MS = 30_000;
const FAILURE_CODES = new Set(["DREAMING_INVALID", "DREAMING_SOURCE_INVALID", "DREAMING_BATCH_CONFLICT"]);

export interface DreamingRunnerOptions {
  service: DreamingService;
  model: LanguageModel;
  budget: ContextBudgetConfig;
  enabled: boolean;
  updated?: () => void;
}

export interface DreamingRunner {
  runOnce(signal?: AbortSignal): Promise<DreamingResult<{ skillIds: string[]; skipped: boolean }>>;
  idle(): void;
  pause(): Promise<void>;
  close(): Promise<void>;
}

/** Runs a single preemptible, tool-less reflection call against host-prepared dreaming batches. */
export function createDreamingRunner(options: DreamingRunnerOptions): DreamingRunner {
  let closed = false;
  let activeAbort: AbortController | undefined;
  let activeTask: Promise<DreamingResult<{ skillIds: string[]; skipped: boolean }>> | undefined;

  const cancelled = (): DreamingResult<never> => ({
    ok: false,
    error: { code: "DREAMING_CANCELLED", message: "Reflection paused" },
  });

  const execute = async (callerSignal?: AbortSignal): Promise<DreamingResult<{ skillIds: string[]; skipped: boolean }>> => {
    if (!options.enabled) {
      return { ok: false, error: { code: "DREAMING_DISABLED", message: "新方法提炼已暂停；已有方法仍可按索引读取" } };
    }
    if (closed) {
      return { ok: false, error: { code: "DREAMING_CLOSED", message: "Dreaming runner closed" } };
    }
    if (activeTask) {
      return { ok: false, error: { code: "BUSY", message: "经验提炼正在进行中" } };
    }

    const controller = new AbortController();
    const signal = controller.signal;
    const onCallerAbort = () => controller.abort(callerSignal?.reason);
    if (callerSignal?.aborted) return cancelled();
    callerSignal?.addEventListener("abort", onCallerAbort, { once: true });
    activeAbort = controller;

    let notified = false;
    const notify = () => {
      if (notified) return;
      notified = true;
      try { options.updated?.(); } catch { /* display only */ }
    };

    const task = (async (): Promise<DreamingResult<{ skillIds: string[]; skipped: boolean }>> => {
      try {
        const prepared = await options.service.prepare(signal);
        if (signal.aborted) return cancelled();
        if (!prepared.ok) return prepared;
        const batch = prepared.value;
        if (batch === null) return { ok: true, value: { skillIds: [], skipped: true } };

        const experienceText = batch.message.parts.flatMap(part => part.type === "text" ? [part.text] : []).join("\n");
        const prompt = `${DREAMING_REFLECTION_INSTRUCTIONS}\n\nExperiences:\n${experienceText}`;
        if (Math.ceil(prompt.length / 2) + options.budget.summaryMaxOutputTokens > availableInputTokens(options.budget)) {
          return { ok: true, value: { skillIds: [], skipped: true } };
        }

        let responseText: string;
        try {
          const response = await generateText({
            model: options.model,
            prompt,
            maxRetries: 0,
            maxOutputTokens: options.budget.summaryMaxOutputTokens,
            abortSignal: AbortSignal.any([signal, AbortSignal.timeout(DREAMING_CALL_TIMEOUT_MS)]),
            providerOptions: { openaiCompatible: { thinking: { type: "disabled" }, reasoningEffort: "off" } },
          });
          responseText = response.text;
        } catch (error) {
          if (signal.aborted) return cancelled();
          const code = error instanceof Error && error.name ? error.name : "DREAMING_MODEL_ERROR";
          const recorded = await options.service.recordFailure(batch, code, signal).catch(() => undefined);
          notify();
          if (signal.aborted) return cancelled();
          return {
            ok: false,
            error: {
              code: recorded?.ok && recorded.value.sealed ? "DREAMING_BATCH_SEALED" : code,
              message: error instanceof Error ? error.message : "Dreaming reflection call failed",
            },
          };
        }

        if (signal.aborted) return cancelled();
        const committed = await options.service.commit(batch, responseText, signal);
        if (signal.aborted && (!committed.ok && committed.error.code !== "DREAMING_COMMIT_UNCERTAIN")) {
          return cancelled();
        }
        if (!committed.ok) {
          if (FAILURE_CODES.has(committed.error.code) && !signal.aborted) {
            await options.service.recordFailure(batch, committed.error.code, signal).catch(() => undefined);
          }
          notify();
          return committed;
        }
        notify();
        return { ok: true, value: { skillIds: committed.value.skillIds, skipped: false } };
      } catch (error) {
        if (signal.aborted) return cancelled();
        notify();
        return {
          ok: false,
          error: { code: "DREAMING_FAILED", message: error instanceof Error ? error.message : "Dreaming reflection failed" },
        };
      } finally {
        callerSignal?.removeEventListener("abort", onCallerAbort);
        if (activeAbort === controller) activeAbort = undefined;
        activeTask = undefined;
      }
    })();

    activeTask = task;
    return task;
  };

  return {
    runOnce: execute,
    idle() {
      if (closed || !options.enabled || activeTask) return;
      void execute().catch(() => { /* never emit unhandled rejection from idle trigger */ });
    },
    async pause() {
      activeAbort?.abort(new DOMException("Foreground chat has priority", "AbortError"));
      await activeTask;
    },
    async close() {
      closed = true;
      activeAbort?.abort(new DOMException("Dreaming runner closed", "AbortError"));
      await activeTask;
    },
  };
}
