import type { ContextCompactor } from "./context-compactor.js";
import type { DreamingRunner } from "./dreaming-runner.js";
import type { MemoryExtraction } from "./memory-extraction.js";

function waitForExtraction(extraction: MemoryExtraction, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>(resolve => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe();
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const check = () => {
      clearTimeout(timer);
      if (settled || signal.aborted || !extraction.diagnostics().running) {
        finish();
        return;
      }
      timer = setTimeout(check, 10);
      timer.unref?.();
    };
    const unsubscribe = extraction.subscribe(() => {
      clearTimeout(timer);
      timer = setTimeout(check, 0);
      timer.unref?.();
    });
    signal.addEventListener("abort", finish, { once: true });
    extraction.idle();
    check();
  });
}

/** One serialized, preemptible Thread idle pipeline: compaction -> memory extraction -> dreaming. */
export function createThreadBackground(
  compactor: ContextCompactor | undefined,
  extraction: MemoryExtraction | undefined,
  dreaming?: DreamingRunner | undefined,
  onSettled?: () => void,
) {
  let generation = 0, closed = false, task: Promise<void> | undefined, abort: AbortController | undefined;
  return {
    idle() {
      if (closed || task) return;
      const epoch = generation, signal = new AbortController(); abort = signal;
      task = (async () => {
        await extraction?.pause();
        await dreaming?.pause();
        while (!signal.signal.aborted && generation === epoch && compactor?.pending) {
          await compactor.runPending(signal.signal);
        }
        if (!signal.signal.aborted && generation === epoch && extraction) {
          await waitForExtraction(extraction, signal.signal);
        }
        if (!signal.signal.aborted && generation === epoch && dreaming) {
          await dreaming.runOnce(signal.signal);
        }
      })().finally(() => {
        task = undefined;
        abort = undefined;
        try { onSettled?.(); } catch { /* Coordinator callbacks cannot break background teardown. */ }
      });
    },
    async pause() {
      generation++;
      abort?.abort();
      await compactor?.pause();
      await extraction?.pause();
      await dreaming?.pause();
      await task;
    },
    async close() {
      closed = true;
      generation++;
      abort?.abort();
      await compactor?.close();
      await extraction?.close();
      await dreaming?.close();
      await task;
    },
  };
}
export type ThreadBackground = ReturnType<typeof createThreadBackground>;
