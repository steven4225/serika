import { generateText, type LanguageModel, type UIMessage } from "ai";
import { z } from "zod";
import { originalBlock } from "./context-source.js";
import { mergeMemory } from "./memory-merge.js";
import { hashCanonicalJson } from "@serika/core";
import { availableInputTokens, defaultContextBudget, type ContextBudgetConfig } from "./context-budget.js";
import { findCommittedUserMessage, withoutConsolidationTurns } from "./consolidation.js";
import { bindMemoryWrite, memoryText, memoryWriteSchema, MEMORY_WRITE_RULES, MemoryWriteValidationError, type MemoryWriteValidationFailure } from "./memory-write.js";
import { MemoryStoreError, type ScopedMemoryStore } from "./memory-types.js";
import { appendMemoryExtractionFailure, memoryExtractionFailure, MemoryExtractionError, type MemoryExtractionStage } from "./memory-extraction-log.js";
import type { V7Change, V7Document } from "./memory-v7-store.js";

const responseSchema = z.object({ proposals: z.array(memoryWriteSchema.safeExtend({ sourceMessageId: z.string().min(1) })),
  outcomes: z.array(z.object({ messageId: z.string().min(1), status: z.enum(["extracted", "no_memory", "deferred"]) }).strict()) }).strict();
const responseFormat = JSON.stringify(z.toJSONSchema(responseSchema));
const IDLE_MS = 30 * 60 * 1000;
const prefixHash = (messages: readonly UIMessage[], id: string) => hashCanonicalJson(JSON.parse(JSON.stringify(messages.slice(0, messages.findIndex(message => message.id === id) + 1))));
export function extractionThreshold(config: ContextBudgetConfig): number {
  const baseline = defaultContextBudget();
  return Math.max(1, Math.min(Math.floor(availableInputTokens(config) / availableInputTokens(baseline) * baseline.summaryInputChunkTokens!), (config.summaryInputChunkTokens ?? availableInputTokens(config)) - 1));
}
export function extractionMessages(messages: readonly UIMessage[]) {
  let excluded = false;
  return withoutConsolidationTurns(messages).filter(message => {
    if (message.role === "user") excluded = !findCommittedUserMessage(messages, message.id);
    return !excluded;
  }).map(message => ({ id: message.id, role: message.role,
    metadata: Object.fromEntries(Object.entries(message.metadata ?? {}).filter(([key]) => ["sentAt", "receivedAt", "timeZone", "channel", "memoryProjectId"].includes(key))), text: memoryText(message),
    tools: message.parts.flatMap(part => part.type.startsWith("tool-") || part.type === "dynamic-tool"
      ? [{ name: "toolName" in part ? part.toolName : part.type.slice(5), status: "state" in part ? part.state : "unknown" }] : []),
    attachments: message.parts.filter(part => part.type === "file").map(part => ({ mediaType: part.mediaType, name: part.filename ?? "attachment" })),
  }));
}
export interface ExtractionDiagnostics { running: boolean; calls: number; completed: number; failed: number; cancelled: number; durationMs: number; pendingSegments: number; error?: string; logError?: string;
  validationFailure?: MemoryWriteValidationFailure & { proposalIndex: number } }

/** One preemptible, tool-free call per block; the Controller owns foreground admission. */
export function createMemoryExtraction(options: { store: ScopedMemoryStore; threadId: string; getMessages(): Promise<UIMessage[]>;
  projectId?: string | null; workspaceRoot?: string; failureLog?: string; model: LanguageModel; budget: ContextBudgetConfig; updated(): void; now?: () => number }) {
  const inProject = (messages: readonly UIMessage[]) => {
    let visible = true;
    return messages.filter(message => {
      if (message.role === "user") { const id = (message.metadata as { memoryProjectId?: unknown } | undefined)?.memoryProjectId; visible = id === undefined || id === (options.projectId ?? null); }
      return visible;
    });
  };
  const now = options.now ?? Date.now, threshold = extractionThreshold(options.budget);
  const diagnostics: ExtractionDiagnostics = { running: false, calls: 0, completed: 0, failed: 0, cancelled: 0, durationMs: 0, pendingSegments: 0 };
  const listeners = new Set<() => void>();
  const recordFailure = async (stage: MemoryExtractionStage, error: unknown) => {
    if (!options.failureLog) return;
    try {
      await appendMemoryExtractionFailure(options.failureLog, memoryExtractionFailure({ stage, error, threadId: options.threadId,
        projectId: options.projectId ?? null, at: new Date(now()) }));
    } catch { diagnostics.logError = "MEMORY_FAILURE_LOG_WRITE_FAILED: 无法写入记忆整理失败记录"; }
  };
  let timer: ReturnType<typeof setTimeout> | undefined, task: Promise<void> | undefined, abort: AbortController | undefined;
  let urgentThrough: string | undefined, mergeFingerprint: string | undefined;
  let generation = 0, closed = false, uncertain = false, lastActivity = now();
  const load = async () => {
    const read = await options.store.readV7!(); if (!read.ok) throw new MemoryExtractionError(read.error.code, read.error.message);
    const messages = await options.getMessages(), document = read.value;
    const saved = document.progress.find(item => item.threadId === options.threadId) ?? null;
    const index = saved?.throughMessageId ? messages.findIndex(message => message.id === saved.throughMessageId) : -1;
    if (saved?.throughMessageId && (index < 0 || prefixHash(messages, saved.throughMessageId) !== saved.prefixHash)) throw new MemoryExtractionError("MEMORY_CURSOR_MISMATCH", "记忆整理进度与当前原文不一致");
    const backlog = messages.slice(index + 1), material = extractionMessages(backlog);
    return { document, saved, messages, backlog, material, tokens: Math.ceil(JSON.stringify(material).length / 2) };
  };
  const extract = async (idle: boolean, epoch: number) => {
    const initial = await load(); if (generation !== epoch || closed) return;
    const { saved, document, messages } = initial;
    let backlog = initial.backlog;
    const pending = saved?.pending ?? [];
    for (const item of pending) if (prefixHash(messages, item.messageId) !== item.prefixHash) throw new MemoryExtractionError("MEMORY_CURSOR_MISMATCH", "记忆整理进度与当前原文不一致");
    const replay = pending.find(item => item.offset !== undefined) ?? (idle ? pending[0] : undefined);
    if (replay) { const index = messages.findIndex(message => message.id === replay.messageId); backlog = messages.slice(index, index + 1); }
    diagnostics.pendingSegments = pending.length + ((saved?.retry?.failures ?? 0) >= 2 ? 1 : 0);
    if (!backlog.length) {
      const fingerprint = JSON.stringify([document.entries, document.library]);
      if (mergeFingerprint === fingerprint) return;
      mergeFingerprint = fingerprint;
      const signal = new AbortController(); abort = signal;
      let mergeStage: MemoryExtractionStage = "prepare";
      try {
        const merged = await mergeMemory({ store: options.store, document, model: options.model, budget: options.budget, signal: signal.signal, stage: stage => { mergeStage = stage; } });
        delete diagnostics.error;
        if (merged) { try { options.updated(); for (const listener of listeners) listener(); } catch {} }
      }
      catch (error) {
        if (!signal.signal.aborted) {
          diagnostics.error = error instanceof MemoryStoreError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : "记忆合并失败";
          uncertain = diagnostics.error.includes("MEMORY_COMMIT_UNCERTAIN");
          await recordFailure(mergeStage, error);
        }
      } finally { if (signal.signal.aborted) mergeFingerprint = undefined; if (abort === signal) abort = undefined; }
      return;
    }
    if (saved?.retry && (saved.retry.failures >= 3 || saved.retry.failures >= 2 && !idle)) return;
    if (!idle && !urgentThrough && !replay && initial.tokens < threshold) return;
    if (saved?.retry && prefixHash(messages, saved.retry.throughMessageId) !== saved.retry.prefixHash) throw new MemoryExtractionError("MEMORY_CURSOR_MISMATCH", "记忆整理进度与当前原文不一致");
    const selected: UIMessage[] = [];
    for (const message of backlog) {
      if (Math.ceil(JSON.stringify(extractionMessages([...selected, message])).length / 2) > threshold) break;
      selected.push(message);
      if (!replay && saved?.retry?.throughMessageId === message.id) break;
    }
    let fragment: { messageId: string; end: number; complete: boolean } | undefined;
    let impassable = false;
    if (!selected.length) {
      const oversized = backlog[0];
      if (!oversized) return;
      const characters = Array.from(memoryText(oversized)), offset = replay?.offset ?? 0;
      let low = 1, high = characters.length - offset, count = 0;
      while (low <= high) {
        const mid = Math.floor((low + high) / 2), part = { ...oversized, parts: [{ type: "text" as const, text: characters.slice(offset, offset + mid).join("") }] };
        if (Math.ceil(JSON.stringify(extractionMessages([part])).length / 2) <= threshold) { count = mid; low = mid + 1; } else high = mid - 1;
      }
      if (!count) { impassable = true; selected.push(oversized); }
      else {
        selected.splice(0, selected.length, { ...oversized, parts: [{ type: "text", text: characters.slice(offset, offset + count).join("") }] });
        fragment = { messageId: oversized.id, end: offset + count, complete: offset + count === characters.length };
      }
    }
    const projectIds = new Set(inProject(messages).map(message => message.id));
    const projectMessages = selected.filter(message => projectIds.has(message.id));
    const users = projectMessages.filter(message => findCommittedUserMessage(messages, message.id));
    const last = selected.at(-1)!.id, selectedHash = prefixHash(messages, last);
    const signal = new AbortController(); abort = signal;
    const started = now(); let dispatched = false;
    const projectId = options.projectId ?? null;
    // An unfinished oversized source is parked, not retried in place: partial coverage is deferred by contract, and a stuck retry would freeze every later message.
    const parked = (messageId: string): V7Document["progress"][number] => {
      const hash = prefixHash(messages, messageId);
      const cursorAt = saved?.throughMessageId ? messages.findIndex(message => message.id === saved.throughMessageId) : -1;
      const messageAt = messages.findIndex(message => message.id === messageId);
      const alreadyPast = messageAt >= 0 && cursorAt >= messageAt;
      const existing = replay?.messageId === messageId ? replay : pending.find(item => item.messageId === messageId);
      const resumeOffset = existing && existing.prefixHash === hash &&
        typeof existing.offset === "number" && Number.isInteger(existing.offset) && existing.offset > 0
        ? existing.offset : 0;
      return { projectId, threadId: options.threadId, throughMessageId: alreadyPast ? saved!.throughMessageId : messageId,
        prefixHash: alreadyPast ? saved!.prefixHash : hash, retry: null,
        pending: [...pending.filter(item => item.messageId !== messageId), { messageId, prefixHash: hash, ...(resumeOffset > 0 ? { offset: resumeOffset } : {}) }] };
    };
    const progress = (failures: number): V7Document["progress"][number] => ({ projectId, threadId: options.threadId,
      throughMessageId: saved?.throughMessageId ?? null, prefixHash: saved?.prefixHash ?? null,
      pending, retry: { throughMessageId: last, prefixHash: selectedHash, failures } });
    let proposalIndex = 0, stage: MemoryExtractionStage = "prepare";
    delete diagnostics.validationFailure;
    try {
      if (impassable) {
        const next = parked(last);
        stage = "save";
        const committed = await options.store.writeV7!([], signal.signal, { expectedProgress: saved, progress: next, automatic: true, sourceOrder: messages.map(message => message.id) });
        if (!committed.ok) {
          if (committed.error.code === "MEMORY_COMMIT_UNCERTAIN") uncertain = true;
          throw new MemoryExtractionError(committed.error.code, committed.error.message);
        }
        diagnostics.completed++; diagnostics.pendingSegments = next.pending.length; delete diagnostics.error;
        return next.throughMessageId !== (saved?.throughMessageId ?? null);
      }
      const facts = document.entries.filter(entry => entry.state === "active" && entry.category !== "document" );
      const eligibleIds = new Set(extractionMessages(projectMessages).map(message => message.id));
      const prompt = originalBlock(projectMessages.filter(message => eligibleIds.has(message.id)), { threadId: options.threadId }) + "\nTask: extract memory from the preceding original block.\n" + MEMORY_WRITE_RULES +
        "\nCurrent preferences and project notes: " + JSON.stringify(facts.map(({ id, revision, text, uncertain, category, identity, scope, sources }) => ({ id, revision, text, uncertain, category, identity, scope, sourceMessageIds: sources.flatMap(source => source.kind === "conversation" ? [source.messageId] : []) }))) +
        "\nExact response JSON Schema (no extra fields; all required fields must be present): " + responseFormat +
        "\nOriginal message order: " + JSON.stringify(messages.map(message => message.id)) + ". Older replay sources must never replace or withdraw newer-source memories. Mark older same-attribute values as superseded by the newer memory. Only chronologically ambiguous values remain diagnostic conflicts.\nReturn ONLY {proposals,outcomes}; each proposal has sourceMessageId and memory_write fields. Return one outcome for EACH ordinary eligible user source in order: extracted, no_memory or deferred. extracted requires ALL durable information accounted for; partial coverage is deferred. No tools, retries or prose. Already attached exact sources need no duplicate proposal. Eligible user IDs: " + JSON.stringify(users.map(user => user.id));
      if (Math.ceil(prompt.length / 2) + options.budget.summaryMaxOutputTokens > availableInputTokens(options.budget)) throw new MemoryExtractionError("MEMORY_EXTRACTION_INPUT_TOO_LARGE", "抽取请求超过有效输入窗口，未调用模型");
      signal.signal.throwIfAborted(); dispatched = projectMessages.length > 0; if (dispatched) diagnostics.calls++;
      stage = "extract";
      const response = projectMessages.length ? await generateText({ model: options.model, prompt, maxRetries: 0,
        maxOutputTokens: options.budget.summaryMaxOutputTokens, abortSignal: AbortSignal.any([signal.signal, AbortSignal.timeout(30_000)]),
        providerOptions: { openaiCompatible: { thinking: { type: "disabled" }, reasoningEffort: "off" } } }) : { text: JSON.stringify({ proposals: [], outcomes: [] }) };
      signal.signal.throwIfAborted();
      stage = "validate";
      const encoded = /```(?:json)?\s*([\s\S]*?)\s*```/i.exec(response.text)?.[1] ?? response.text;
      let decoded: unknown;
      try { decoded = JSON.parse(encoded); } catch { throw new MemoryExtractionError("MEMORY_EXTRACTION_JSON_INVALID", "抽取输出不是完整 JSON，未保存"); }
      const parsed = responseSchema.safeParse(decoded);
      if (!parsed.success) throw new MemoryExtractionError("MEMORY_EXTRACTION_SCHEMA_INVALID", "抽取输出格式无效，未保存");
      if (JSON.stringify(parsed.data.outcomes.map(outcome => outcome.messageId)) !== JSON.stringify(users.map(user => user.id))) throw new MemoryExtractionError("MEMORY_EXTRACTION_COVERAGE_INVALID", "抽取覆盖顺序无效");
      const changes: V7Change[] = parsed.data.proposals.map((proposal, index) => {
        proposalIndex = index;
        const user = users.find(user => user.id === proposal.sourceMessageId); if (!user || !memoryText(user).includes(proposal.sourceQuote)) throw new MemoryExtractionError("MEMORY_SOURCE_INVALID", "抽取来源越界");
        const { sourceMessageId: _id, ...write } = proposal;
        return bindMemoryWrite(write, { messages, user, threadId: options.threadId });
      }).filter(change => !("text" in change && document.entries.some(entry => JSON.stringify(entry.scope) === JSON.stringify(change.scope) && entry.text === change.text && entry.sources.some(source => source.kind === "conversation" && change.source.kind === "conversation" && source.messageId === change.source.messageId && source.quote === change.source.quote))));
      for (const outcome of parsed.data.outcomes) if (outcome.status === "extracted" && !parsed.data.proposals.some(proposal => proposal.sourceMessageId === outcome.messageId)) throw new MemoryExtractionError("MEMORY_EXTRACTION_COVERAGE_INVALID", "extracted 缺少来源提议");
      const firstDeferred = parsed.data.outcomes.findIndex(outcome => outcome.status === "deferred");
      const boundary = firstDeferred < 0 ? last : selected[selected.findIndex(message => message.id === users[firstDeferred]!.id) - 1]?.id ?? saved?.throughMessageId ?? null;
      let next: V7Document["progress"][number] = { projectId, pending, threadId: options.threadId, throughMessageId: boundary,
        prefixHash: boundary ? prefixHash(messages, boundary) : null, retry: firstDeferred < 0 ? null : progress(Math.min(3, (saved?.retry?.failures ?? 0) + 1)).retry };
      let skippedFragment = false;
      if (fragment && !fragment.complete && firstDeferred >= 0 && users[firstDeferred]?.id === fragment.messageId) { next = parked(fragment.messageId); skippedFragment = true; }
      else if (fragment && firstDeferred < 0 && !fragment.complete) next = {
        projectId, threadId: options.threadId, throughMessageId: saved?.throughMessageId ?? null, prefixHash: saved?.prefixHash ?? null, retry: null,
        pending: [...pending.filter(item => item.messageId !== fragment!.messageId), { messageId: fragment.messageId, prefixHash: selectedHash, offset: fragment.end }],
      };
      else if (replay) next = { ...next, throughMessageId: saved?.throughMessageId ?? null, prefixHash: saved?.prefixHash ?? null, retry: firstDeferred < 0 ? null : next.retry, pending: firstDeferred < 0 ? pending.filter(item => item.messageId !== replay.messageId) : pending,
        ...((saved?.throughMessageId === null || messages.findIndex(message => message.id === saved?.throughMessageId) < messages.findIndex(message => message.id === replay.messageId)) && firstDeferred < 0
          ? { throughMessageId: last, prefixHash: selectedHash } : {}) };
      if (urgentThrough && next.throughMessageId && messages.findIndex(message => message.id === next.throughMessageId) >= messages.findIndex(message => message.id === urgentThrough)) urgentThrough = undefined;
      const fresh = await options.getMessages(); if (prefixHash(fresh, last) !== selectedHash) throw new MemoryExtractionError("MEMORY_SOURCE_CHANGED", "抽取原文已变化");
      stage = "save";
      const committed = await options.store.writeV7!(changes, signal.signal, { expectedProgress: saved, progress: next, automatic: true, reextract: !!replay, sourceOrder: messages.map(message => message.id) });
      if (!committed.ok) {
        if (committed.error.code === "MEMORY_COMMIT_UNCERTAIN") uncertain = true;
        throw new MemoryExtractionError(committed.error.code, committed.error.message);
      }
      diagnostics.completed++; diagnostics.pendingSegments = next.pending.length + ((next.retry?.failures ?? 0) >= 2 ? 1 : 0); delete diagnostics.error;
      const moved = next.throughMessageId !== (saved?.throughMessageId ?? null);
      return skippedFragment ? moved : next.retry === null && (fragment?.complete === false || moved);
    } catch (error) {
      if (signal.signal.aborted) { if (dispatched) diagnostics.cancelled++; return; }
      if (fragment && !fragment.complete && error instanceof MemoryExtractionError && (error.code === "MEMORY_EXTRACTION_INPUT_TOO_LARGE" || error.code === "MEMORY_EXTRACTION_METADATA_TOO_LARGE")) {
        const next = parked(fragment.messageId);
        const committed = await options.store.writeV7!([], signal.signal, { expectedProgress: saved, progress: next, automatic: true, sourceOrder: messages.map(message => message.id) }).catch(() => undefined);
        if (committed?.ok) {
          diagnostics.completed++; diagnostics.pendingSegments = next.pending.length; delete diagnostics.error;
          return next.throughMessageId !== (saved?.throughMessageId ?? null);
        }
        if (committed && !committed.ok && committed.error.code === "MEMORY_COMMIT_UNCERTAIN") uncertain = true;
      }
      diagnostics.failed++; diagnostics.error = error instanceof MemoryStoreError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : "抽取失败";
      await recordFailure(stage, error);
      if (error instanceof MemoryWriteValidationError) diagnostics.validationFailure = { ...error.validationFailure, proposalIndex };
      if (!uncertain && !diagnostics.error.includes("MEMORY_LIMIT_EXCEEDED") && !diagnostics.error.includes("MEMORY_CURSOR_MISMATCH")) {
        const failure = await options.store.writeV7!([], signal.signal, { expectedProgress: saved, progress: progress(Math.min(3, (saved?.retry?.failures ?? 0) + 1)) });
        if (!failure.ok) { diagnostics.error = `${failure.error.code}: ${failure.error.message}`; uncertain = failure.error.code === "MEMORY_COMMIT_UNCERTAIN"; await recordFailure("save", new MemoryExtractionError(failure.error.code, failure.error.message)); }
        else diagnostics.pendingSegments = pending.length + ((saved?.retry?.failures ?? 0) + 1 >= 2 ? 1 : 0);
      }
    } finally { diagnostics.durationMs += now() - started; if (abort === signal) abort = undefined;
      try { options.updated(); for (const listener of listeners) listener(); } catch { /* display only */ }
    }
  };
  const consider = (idle: boolean) => {
    if (closed || uncertain || task) return;
    const epoch = generation; diagnostics.running = true;
    let drain = false;
    task = extract(idle, epoch).then(advanced => { drain = advanced === true; }).catch(async error => { diagnostics.error = error instanceof MemoryStoreError ? `${error.code}: ${error.message}` : error instanceof Error ? error.message : "抽取准备失败"; await recordFailure("prepare", error); }).finally(() => {
      task = undefined; diagnostics.running = false;
      if (!closed && generation === epoch) { clearTimeout(timer); if (drain) queueMicrotask(() => consider(false)); else { timer = setTimeout(() => consider(true), IDLE_MS); timer.unref(); } }
    });
  };
  return {
    afterMask(messageId: string) { urgentThrough = messageId; },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    diagnostics: () => structuredClone(diagnostics),
    async backlog() { const loaded = await load(); const ids = new Set(inProject(loaded.messages).map(message => message.id)); return loaded.backlog.filter(message => ids.has(message.id) && findCommittedUserMessage(loaded.messages, message.id)).length; },
    idle() { lastActivity = now(); consider(false); clearTimeout(timer); timer = setTimeout(() => { if (now() - lastActivity >= IDLE_MS) consider(true); }, IDLE_MS); timer.unref(); },
    async pause() { generation++; clearTimeout(timer); abort?.abort(new DOMException("Foreground chat has priority", "AbortError")); await task; },
    async close() { closed = true; generation++; clearTimeout(timer); abort?.abort(); await task; },
  };
}
export type MemoryExtraction = ReturnType<typeof createMemoryExtraction>;
