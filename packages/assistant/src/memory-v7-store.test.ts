import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { simulateReadableStream, type UIMessage } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { hashCanonicalJson } from "@serika/core";
import { createRuntimeApp } from "./app.js";
import { createAssistantController } from "./assistant-controller.js";
import { expandMessageReferences } from "./context-assembler.js";
import { DEFAULT_CONTEXT_BUDGET_CONFIG, defaultContextBudget, effectiveContextBudget } from "./context-budget.js";
import { assertExperimentalDataPaths } from "./experimental-data.js";
import { readMemoryExtractionFailures } from "./memory-extraction-log.js";
import { createMemoryExtraction } from "./memory-extraction.js";
import { readMemoryFactReceipts } from "./memory-factual-receipts.js";
import { readMemoryHealth } from "./memory-health.js";
import type { MemoryImportConfirm, MemoryImportEntry } from "./memory-import.js";
import { legacyDocumentId, memoryDocumentChunks } from "./memory-library.js";
import { memoryPage, validMemoryEdit } from "./memory-management.js";
import { mergeMemory } from "./memory-merge.js";
import { memorySnapshot } from "./memory-snapshot.js";
import type { MemoryEntry, ScopedMemoryStore } from "./memory-types.js";
import { createMemoryStore, V7MemoryStore, v7Conflicts, validateV7MemoryDocument, type V7Change, type V7Document, type V7Entry } from "./memory-v7-store.js";
import { bindMemoryWrite, MEMORY_WRITE_RULES } from "./memory-write.js";
import { SKILL_INSTRUCTIONS_MAX_BYTES } from "./skill-catalog.js";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((d) => rm(d, { recursive: true, force: true }))); });
const makeDir = async (prefix = "serika-mem-") => { const d = await realpath(await mkdtemp(join(tmpdir(), prefix))); dirs.push(d); return d; };
const usage = { inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } };
const userMsg = (id: string, text: string): UIMessage => ({ id, role: "user", parts: [{ type: "text", text }] });
const settle = async (cond: () => boolean) => {
  const end = Date.now() + 5_000;
  while (!cond()) { if (Date.now() > end) throw new Error("timeout"); await new Promise((r) => setImmediate(r)); }
};
const change = (value = "北京", attribute = "住址"): Extract<V7Change, { text: string }> => ({
  operation: "add", text: `我住在${value}`, category: "note", scope: { kind: "user" },
  identity: { subject: "user", attribute, value },
  source: { kind: "conversation", threadId: "t", messageId: value, quote: `我住在${value}`, sentAt: "2026-10-21T01:00:00Z" },
});
const mockGen = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value) }],
  finishReason: { unified: "stop" as const, raw: undefined }, usage, warnings: [],
});

describe("V7MemoryStore core, scope isolation & commit barriers", () => {
  it("refuses v5/v6 without writes and blocks daily data paths and symlink aliases", async () => {
    const root = await makeDir();
    await mkdir(join(root, ".runloom"));
    const file = join(root, ".runloom/memory.json");
    for (const [ver, body] of [
      [5, JSON.stringify({ version: 5, lastWrittenAt: null, entries: [], candidates: [], consolidationCursors: [], library: { revision: 0, folders: [], documents: [] } })],
      [6, '{"version":6}'],
    ] as const) {
      await writeFile(file, body);
      const store = new V7MemoryStore(file, null);
      const res = await store.readV7();
      assert.equal(res.ok, false);
      if (!res.ok) {
        assert.equal(res.error.code, "MEMORY_MIGRATION_REQUIRED");
        if (ver === 6) assert.match(res.error.message, /memory-upgrade\.mjs.*--dry-run/);
      }
      assert.equal((await store.add({ text: "x", scope: { kind: "user" } })).ok, false);
      assert.equal(await readFile(file, "utf8"), body);
    }

    const daily = join(homedir(), ".config/@aisdk-agent/desktop");
    assert.throws(() => assertExperimentalDataPaths([daily, join(daily, "workspaces/personal")]), /拒绝写入/);
    await symlink(daily, join(root, "alias"));
    assert.throws(() => assertExperimentalDataPaths([join(root, "alias", "child")]), /拒绝写入/);
    assert.equal((await new V7MemoryStore(join(root, "alias/.runloom/memory.json"), null).writeV7([change()])).ok, false);
  });

  it("persists v7 replacement/undo/retract/conflict, manual-correction protection, and source suppression", async () => {
    const root = await makeDir();
    const file = join(root, ".runloom/memory.json");
    let store = new V7MemoryStore(file, null);
    const added = await store.writeV7([{ ...change(), uncertain: true }]); assert.ok(added.ok);
    const old = added.value[0]!;
    assert.equal(old.uncertain, true);

    const replaced = await store.writeV7([{ ...change("上海"), operation: "replace", id: old.id, expectedRevision: old.revision! }]); assert.ok(replaced.ok);
    store = new V7MemoryStore(file, null);
    assert.ok((await store.writeV7([{ operation: "undo", id: replaced.value[0]!.id, expectedRevision: replaced.value[0]!.revision!, source: { kind: "manual" } }])).ok);
    const cur = await store.get(old.id); assert.ok(cur.ok && cur.entry.enabled && cur.entry.uncertain);

    const retracted = await store.writeV7([{ operation: "retract", id: old.id, expectedRevision: cur.entry.revision!, source: { kind: "manual" } }]); assert.ok(retracted.ok);
    assert.ok((await store.writeV7([{ operation: "undo", id: old.id, expectedRevision: retracted.value[0]!.revision!, source: { kind: "manual" } }])).ok);
    assert.ok((await store.writeV7([change("杭州"), change("深圳", "公司地址")])).ok);
    const doc = await store.readV7(); assert.ok(doc.ok);
    assert.equal(v7Conflicts(doc.value.entries).length, 1);

    // Deleting a fact suppresses its exact source+identity across reopen without suppressing unrelated attributes
    const victim = doc.value.entries.find((e) => e.id === old.id)!;
    assert.ok((await store.deleteMemory({ id: victim.id, expectedRevision: victim.revision })).ok);
    assert.ok((await store.writeV7([{ ...change(), text: "北京是我的住址" }])).ok);
    const after = await new V7MemoryStore(file, null).readV7(); assert.ok(after.ok);
    assert.equal(after.value.entries.some((e) => e.id === old.id || e.text === "北京是我的住址"), false);
    assert.equal(after.value.suppressed.length, 1);

    // Automatic replay cannot overwrite a manual correction
    const cRoot = await makeDir(); const cFile = join(cRoot, "memory.json");
    const cStore = new V7MemoryStore(cFile, "a");
    const orig = change(); const cAdd = await cStore.writeV7([orig]); assert.ok(cAdd.ok);
    const corrected = await cStore.update(cAdd.value[0]!.id, { expectedRevision: 1, text: "我住在上海" }); assert.ok(corrected.ok);
    assert.deepEqual(corrected.entry.source, { kind: "manual" });
    const replay = await cStore.writeV7([orig], undefined, { automatic: true });
    assert.ok(replay.ok); assert.deepEqual(replay.value, []);
    assert.ok((await cStore.deleteMemory({ id: corrected.entry.id, expectedRevision: corrected.entry.revision! })).ok);
    const replayAfterDel = await cStore.writeV7([{ ...orig, text: "北京是我的住址" }], undefined, { automatic: true, reextract: true });
    assert.ok(replayAfterDel.ok); assert.deepEqual(replayAfterDel.value, []);
    assert.equal((await cStore.writeV7([{ ...orig, scope: { kind: "project", projectId: "a" } }], undefined, { automatic: true })).ok, true);
  });

  it("isolates user vs project scopes, shares commit barrier with progress, enforces capacity, and redacts privacy", async () => {
    const root = await makeDir();
    const file = join(root, "memory.json");
    const a = new V7MemoryStore(file, "a"); const b = new V7MemoryStore(file, "b"); const none = new V7MemoryStore(file, null);
    const progress: V7Document["progress"][number] = { threadId: "t", projectId: "a", throughMessageId: "北京", prefixHash: "a", pending: [], retry: null };
    const written = await a.writeV7([change(), { ...change("上海"), scope: { kind: "project", projectId: "a" } }], undefined, { progress, expectedProgress: null });
    assert.ok(written.ok);
    const [uEntry, pEntry] = written.value;
    for (const other of [b, none]) {
      const l = await other.list(); assert.ok(l.ok); assert.deepEqual(l.entries.map((e) => e.id), [uEntry!.id]);
      assert.equal((await other.get(pEntry!.id)).ok, false);
      assert.equal((await other.update(pEntry!.id, { expectedRevision: 1, text: "x" })).ok, false);
    }
    assert.equal((await a.mergeV7({ members: [{ id: uEntry!.id, revision: 1 }, { id: pEntry!.id, revision: 1 }], text: "mix" })).ok, false);

    // Pre-rename vs post-rename commit barrier with progress
    for (const phase of ["before-rename", "after-rename"] as const) {
      const pDir = await makeDir();
      const writer = new V7MemoryStore(join(pDir, "memory.json"), null, (obs) => { if (obs === phase) throw new Error(phase); });
      const r = await writer.writeV7([change()], undefined, { progress: { ...progress, projectId: null }, expectedProgress: null });
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.error.code, phase === "after-rename" ? "MEMORY_COMMIT_UNCERTAIN" : "WRITE_FAILED");
      const check = await new V7MemoryStore(join(pDir, "memory.json"), null).readV7(); assert.ok(check.ok);
      assert.equal(check.value.entries.length, phase === "after-rename" ? 1 : 0);
    }

    // Privacy redaction survives after-rename fault & blocks undo
    const prDir = await makeDir(); const prFile = join(prDir, "memory.json");
    const prStore = new V7MemoryStore(prFile, null);
    const s = await prStore.writeV7([change()]); assert.ok(s.ok);
    const rep = await prStore.writeV7([{ ...change("上海"), operation: "replace", id: s.value[0]!.id, expectedRevision: 1 }]); assert.ok(rep.ok);
    const faulty = new V7MemoryStore(prFile, null, (p) => { if (p === "after-rename") throw new Error("lost"); });
    const ex = await faulty.excludeSources("t", ["北京"]);
    assert.equal(!ex.ok && ex.error.code, "MEMORY_COMMIT_UNCERTAIN");
    const rd = await prStore.readV7(); assert.ok(rd.ok);
    assert.doesNotMatch(JSON.stringify(rd.value), /我住在北京/);
    assert.equal((await prStore.writeV7([{ operation: "undo", id: rep.value[0]!.id, expectedRevision: 1, source: { kind: "manual" } }])).ok, false);

    // Capacity reservation: automatic stops before hard limit; explicit hits hard limit
    const capDir = await makeDir(); const capFile = join(capDir, "memory.json");
    const capStore = new V7MemoryStore(capFile, null);
    assert.ok((await capStore.writeV7([change()])).ok);
    const loaded = await capStore.readV7(); assert.ok(loaded.ok);
    const doc = loaded.value;
    doc.entries = Array.from({ length: 511 }, (_, i) => ({ ...doc.entries[0]!, id: String(i) }));
    await writeFile(capFile, JSON.stringify(doc));
    assert.equal((await capStore.writeV7([change("上海")], undefined, { automatic: true })).ok, false);
    assert.equal((await capStore.writeV7([change("上海")])).ok, true);
    const full = await capStore.writeV7([change("杭州")]);
    assert.equal(!full.ok && full.error.code, "MEMORY_LIMIT_EXCEEDED");

    // Non-default filename independence
    const sibDir = await makeDir();
    const fa = join(sibDir, "a.json"); const fb = join(sibDir, "b.json");
    assert.ok((await new V7MemoryStore(fa, null).writeV7([change()])).ok);
    assert.ok((await new V7MemoryStore(fb, null).writeV7([change("上海")])).ok);
    assert.equal((await readdir(sibDir)).includes("memory.json"), false);
  });
});

describe("Memory library, import, receipts, health, merge & management", () => {
  it("persists library folders/documents with Unicode fidelity, CAS conflicts, and project isolation", async () => {
    const root = await makeDir(); const file = join(root, "memory.json");
    const a = new V7MemoryStore(file, "project-a"); const b = new V7MemoryStore(file, "project-b");
    const folderId = randomUUID(); const docId = randomUUID();
    const f = await a.changeLibrary({ operation: "create-folder", expectedRevision: 0, id: folderId, name: "设定" }); assert.ok(f.ok);
    const body = "# Character\r\n\r\n" + "温暖直接。👩🏽‍💻\n".repeat(120);
    assert.equal(memoryDocumentChunks(body).join(""), body);
    assert.ok((await a.changeLibrary({ operation: "save-document", expectedRevision: f.value.revision, id: docId, title: "角色", folderId, text: body, entries: [] })).ok);
    const loaded = await a.readLibraryDocument(docId); assert.ok(loaded.ok);
    assert.equal(loaded.value.text, body);
    assert.equal((await b.readLibraryDocument(docId)).ok, false);
    assert.equal((await a.changeLibrary({ operation: "remove-folder", id: folderId, expectedRevision: loaded.value.libraryRevision })).ok, false);
    assert.equal((await a.changeLibrary({ operation: "save-document", expectedRevision: loaded.value.libraryRevision, id: docId, title: "x", folderId, text: "y".repeat(65_537), entries: [] })).ok, false);
    assert.equal((await new V7MemoryStore(file, null).changeLibrary({ operation: "save-document", expectedRevision: loaded.value.libraryRevision, id: randomUUID(), title: "t", folderId: null, text: "x", entries: [] })).ok, false);
    const pref = await a.add({ text: "偏好简洁", scope: { kind: "user" }, kind: "preference" }); assert.ok(pref.ok);
    assert.ok((await b.getLibrary()).ok && (await b.getLibrary() as { ok: true; value: { documents: { id: string }[] } }).value.documents.some((d) => d.id === legacyDocumentId(pref.entry.id)));
  });

  it("handles atomic import preview/confirm/idempotency/receipts, fact receipts, health, and merge undo", async () => {
    const root = await makeDir(); const file = join(root, "memory.json");
    const store = new V7MemoryStore(file, null);
    const items: MemoryImportEntry[] = [{ text: "Use Chinese", kind: "preference", scope: { kind: "user" } }, { text: "Notes", kind: "note", scope: { kind: "user" } }];
    const prev = await store.previewImport(items); assert.ok(prev.ok);
    await assert.rejects(readFile(file), { code: "ENOENT" });
    assert.equal((await store.previewImport([])).ok, false);
    const confirm: MemoryImportConfirm = { entries: [...items, items[0]!], snapshot: prev.value.snapshot, operationId: "imp-1" };
    const imported = await store.confirmImport(confirm, "thread"); assert.ok(imported.ok);
    assert.deepEqual(imported.value.items.map((x) => x.status), ["saved", "saved", "existing"]);
    const before = await readFile(file, "utf8");
    assert.deepEqual(await new V7MemoryStore(file, null).confirmImport(confirm, "thread"), imported);
    assert.equal(await readFile(file, "utf8"), before);
    assert.equal((await store.confirmImport(confirm, "other")).ok, false);

    // Fact receipts & health
    const rDir = await makeDir(); const rStore = createMemoryStore(join(rDir, "memory.json"), null);
    const saved = await rStore.writeV7!([{ operation: "add", scope: { kind: "user" }, text: "old", category: "note", source: { kind: "conversation", threadId: "t", messageId: "0", quote: "old", sentAt: null } }]); assert.ok(saved.ok);
    const rec = await readMemoryFactReceipts(rStore, "t"); assert.ok(rec.ok && rec.value[0]?.text === "已保存");
    assert.deepEqual(await readMemoryHealth(undefined, "t", new Date()), { status: "disabled" });
    const h = await readMemoryHealth({ async list() { return { ok: true, entries: [{ id: "1", text: "a", enabled: true, status: "active", pinned: true }, { id: "2", text: "b", enabled: false, status: "active" }] as MemoryEntry[] }; } } as ScopedMemoryStore, "t", new Date("2026-09-27T00:00:00Z"));
    assert.equal(h.status === "ready" && h.eligibleEntries === 1 && h.excluded.disabled === 1, true);
    assert.equal(Buffer.byteLength(MEMORY_WRITE_RULES) <= SKILL_INSTRUCTIONS_MAX_BYTES, true);

    // Overflow merge preserves pin/sources and cold undo restores all originals
    const mDir = await makeDir(); const mStore = new V7MemoryStore(join(mDir, "memory.json"), null);
    const text = "我希望所有项目的输出都保留完整原因和具体证据".repeat(20) + "；如果有不确定内容请明确标出；请使用中文";
    for (let i = 0; i < 4; i++) {
      const u = userMsg(`u${i}`, text);
      const w = await mStore.writeV7([bindMemoryWrite({ operation: "add", scope: "user", category: "preference", text, sourceQuote: text, identity: { subject: "用户", attribute: "偏好", value: "中文" } }, { messages: [u], user: u, threadId: "t" })]);
      assert.ok(w.ok);
      if (i === 1) assert.ok((await mStore.update(w.value[0]!.id, { expectedRevision: 1, pinned: true })).ok);
    }
    const loaded = await mStore.readV7(); assert.ok(loaded.ok);
    const memRefs = loaded.value.entries.map(({ id, revision }) => ({ id, revision }));
    const merged = await mergeMemory({ store: mStore, document: loaded.value, model: new MockLanguageModelV3({ doGenerate: async () => mockGen({ merge: { members: memRefs, text } }) }), budget: effectiveContextBudget(defaultContextBudget(), { provider: "t", modelId: "m", source: "configuration", contextWindowTokens: 32_768 }), signal: new AbortController().signal });
    assert.equal(merged, true);
    const afterMerge = await mStore.readV7(); assert.ok(afterMerge.ok);
    const mEntry = afterMerge.value.entries.find((e) => e.state === "active")!;
    assert.equal(mEntry.pinned, true); assert.equal(mEntry.sources.length, 4);
    assert.ok((await mStore.writeV7([{ operation: "undo", id: mEntry.id, expectedRevision: mEntry.revision, source: { kind: "manual" } }])).ok);
    assert.equal((await mStore.readV7() as { ok: true; value: V7Document }).value.entries.filter((e) => e.state === "active").length, 4);
    assert.equal(memorySnapshot([{ id: "1", text: "p", pinned: true, enabled: true }], { now: new Date() }).entries.length, 1);
  });

  it("logs extraction failures without leaking secrets, enforces exact quotes, isolates runtime project scopes, and bounds management pages", async () => {
    const root = await makeDir(); const data = join(root, "data"); await mkdir(data);
    const secret = "PRIVATE_CONVERSATION_SECRET";
    const failureLog = join(data, "memory-extraction-failures.jsonl");
    const ext = createMemoryExtraction({ store: createMemoryStore(join(data, "memory.json"), "p1"), threadId: "t1", projectId: "p1", failureLog, budget: defaultContextBudget(), getMessages: async () => [userMsg("u", secret)], updated() {}, model: new MockLanguageModelV3({ doGenerate: async () => { throw new Error(secret); } }) });
    try {
      ext.afterMask("u"); ext.idle(); await settle(() => !ext.diagnostics().running);
      const rows = await readMemoryExtractionFailures(failureLog, { threadId: "t1", projectId: "p1" });
      assert.equal(rows[0]?.stage, "extract");
      assert.doesNotMatch(await readFile(failureLog, "utf8"), new RegExp(secret));
      assert.deepEqual(await readMemoryExtractionFailures(failureLog, { threadId: "other", projectId: "p1" }), []);
    } finally { await ext.close(); }

    // Uncertain extraction keeps exact user quote; stale older replay cannot supersede newer source
    const qRoot = await makeDir(); const qStore = createMemoryStore(join(qRoot, "memory.json"), null);
    const quote = "我喜欢甜咖啡，但我又不喜欢甜咖啡";
    const qMsgs: UIMessage[] = [{ id: "a", role: "assistant", parts: [{ type: "text", text: "你喜欢甜咖啡吗" }] }, userMsg("u", quote)];
    const qExt = createMemoryExtraction({ store: qStore, threadId: "t", budget: DEFAULT_CONTEXT_BUDGET_CONFIG, getMessages: async () => qMsgs, updated() {}, model: new MockLanguageModelV3({ doGenerate: async () => mockGen({ proposals: [{ operation: "add", scope: "user", text: "rewritten", uncertain: true, category: "preference", sourceMessageId: "u", sourceQuote: quote, identity: { subject: "user", attribute: "coffee", value: "甜咖啡" }, proposal: { messageId: "a", quote: "甜咖啡", valueQuote: "甜咖啡" } }], outcomes: [{ messageId: "u", status: "extracted" }] }) }) });
    try {
      qExt.afterMask("u"); qExt.idle(); await settle(() => !qExt.diagnostics().running && qExt.diagnostics().completed === 1);
      const saved = await qStore.readV7!(); assert.ok(saved.ok);
      assert.equal(saved.value.entries[0]?.text, quote);
      assert.equal(saved.value.entries[0]?.uncertain, true);
    } finally { await qExt.close(); }

    // Foreign-project source excluded from extraction
    const sRoot = await makeDir(); const sStore = createMemoryStore(join(sRoot, "memory.json"), "A");
    const sMsgs: UIMessage[] = ["A", "B"].map((id) => ({ id, role: "user", metadata: { memoryProjectId: id }, parts: [{ type: "text", text: `${id}_SRC` }] }));
    const sExt = createMemoryExtraction({ store: sStore, projectId: "A", threadId: "t", budget: DEFAULT_CONTEXT_BUDGET_CONFIG, getMessages: async () => sMsgs, updated() {}, model: new MockLanguageModelV3({ doGenerate: async (req) => { assert.doesNotMatch(JSON.stringify(req.prompt), /B_SRC/); return mockGen({ proposals: [{ operation: "add", scope: "project", text: "B_SRC", category: "note", sourceMessageId: "B", sourceQuote: "B_SRC", identity: { subject: "user", attribute: "p", value: "B" } }], outcomes: [{ messageId: "A", status: "extracted" }] }); } }) });
    try {
      sExt.afterMask("A"); sExt.idle(); await settle(() => !sExt.diagnostics().running);
      assert.match(sExt.diagnostics().error ?? "", /抽取来源越界/);
      assert.equal((await sStore.readV7!() as { ok: true; value: V7Document }).value.entries.length, 0);
    } finally { await sExt.close(); }

    // Unknown historical memory tool output omitted from project model views
    const hist: UIMessage[] = [{ id: "tool", role: "assistant", parts: [{ type: "dynamic-tool", toolName: "memory_read", toolCallId: "o", state: "output-available", input: {}, output: { ok: true, entries: [{ text: "UNKNOWN_SCOPE" }] } }] }];
    assert.doesNotMatch(JSON.stringify(expandMessageReferences(hist, "A")), /UNKNOWN_SCOPE/);

    // Management pages & controller memory CRUD
    assert.equal(memoryPage(Array.from({ length: 30 }, (_, i) => ({ id: String(i), text: "x", enabled: true, revision: 1 }))).ok, true);
    assert.equal(validMemoryEdit({ id: "x", expectedRevision: 1, source: { kind: "manual" } } as never), false);
    const mRoot = await makeDir(); const ws = join(mRoot, "ws"); await mkdir(ws);
    const cfg = join(mRoot, "config.json"); await writeFile(cfg, JSON.stringify({ version: 2, authorizedDirectories: [{ path: ws, access: "readwrite" }], modules: { memory: { enabled: true } } }));
    const app = await createRuntimeApp({ directory: join(mRoot, "t"), assistant: { dataDirectory: join(ws, ".runloom"), threadId: "ta", configPath: cfg }, modelAlias: "m", model: new MockLanguageModelV3({ doStream: async () => ({ stream: simulateReadableStream({ chunks: [{ type: "stream-start" as const, warnings: [] }, { type: "text-start" as const, id: "t" }, { type: "text-delta" as const, id: "t", delta: "ok" }, { type: "text-end" as const, id: "t" }, { type: "finish" as const, finishReason: { unified: "stop" as const, raw: undefined }, usage }] }) }) }), output: new PassThrough(), env: {}, cwd: mRoot });
    const c = createAssistantController(app);
    try {
      const a = await app.memoryStore!.add({ scope: { kind: "user" }, text: "结论先行" }); assert.ok(a.ok);
      assert.equal((await c.memory.list()).ok, true);
      assert.equal((await c.memory.update({ id: a.entry.id, expectedRevision: 99, text: "bad" })).ok, false);
      assert.equal((await c.memory.update({ id: a.entry.id, expectedRevision: 1, pinned: true })).ok, true);
      const h = hashCanonicalJson({ ok: true }); assert.ok(h.startsWith("jcs-sha256:v1"));
    } finally { await c.shutdown(); }
  });

  it("omits hardcoded local repo path from v6 migration error", async () => {
    const root = await makeDir();
    const file = join(root, "memory.json");
    await writeFile(file, '{"version":6}');
    const store = new V7MemoryStore(file, null);
    const res = await store.readV7();
    assert.equal(res.ok, false);
    if (!res.ok) {
      const expectedRepoRoot = fileURLToPath(new URL("../../..", import.meta.url)).replace(/\/$/, "");
      assert.equal(res.error.code, "MEMORY_MIGRATION_REQUIRED");
      assert.match(res.error.message, /memory-upgrade\.mjs.*--project/);
      assert.equal(res.error.message.includes(`'--project' '${expectedRepoRoot}'`), true);
      assert.equal(res.error.message.includes(`'--memory' '${file}'`), true);
      const stripped = res.error.message
        .replaceAll(expectedRepoRoot, "")
        .replaceAll(file, "")
        .replaceAll(process.execPath, "");
      assert.doesNotMatch(stripped, /\/Users\//);
    }
  });

  it("preserves fragment offset when parked on deferred/input-too-large and rejects changed prefixHash", async () => {
    const root = await makeDir();
    const file = join(root, "memory.json");
    const store = createMemoryStore(file, null);
    const text = "PART_ONE_" + "a".repeat(800) + "PART_TWO_" + "b".repeat(800) + "PART_THREE_" + "c".repeat(200);
    const messages: UIMessage[] = [userMsg("big", text)];
    const budget = { ...defaultContextBudget(), summaryInputChunkTokens: 400, summaryMaxOutputTokens: 200 };

    const seenPrompts: string[] = [];
    let firstPhaseCalls = 0;
    const ext1 = createMemoryExtraction({
      store, threadId: "t", budget, getMessages: async () => messages, updated() {},
      model: new MockLanguageModelV3({
        doGenerate: async (req) => {
          const prompt = JSON.stringify(req.prompt);
          seenPrompts.push(prompt);
          firstPhaseCalls += 1;
          const status = firstPhaseCalls === 1 ? "no_memory" : "deferred";
          return mockGen({ proposals: [], outcomes: [{ messageId: "big", status }] });
        },
      }),
    });
    try {
      ext1.afterMask("big");
      ext1.idle();
      await settle(() => !ext1.diagnostics().running && firstPhaseCalls >= 3);
    } finally { await ext1.close(); }

    assert.match(seenPrompts[0]!, /PART_ONE_/);
    assert.doesNotMatch(seenPrompts[0]!, /PART_TWO_/);
    assert.doesNotMatch(seenPrompts[1]!, /PART_ONE_/);
    assert.match(seenPrompts[1]!, /PART_TWO_/);
    assert.doesNotMatch(seenPrompts[2]!, /PART_ONE_/);

    const parkedDoc = await store.readV7!();
    assert.ok(parkedDoc.ok);
    const parkedProgress = parkedDoc.value.progress.find((p) => p.threadId === "t");
    assert.ok(parkedProgress);
    assert.equal(parkedProgress.throughMessageId, "big");
    assert.equal(parkedProgress.pending.length, 1);
    const savedOffset = parkedProgress.pending[0]!.offset;
    assert.equal(typeof savedOffset === "number" && savedOffset > 0, true);

    // Subsequent replay resumes from the parked offset instead of restarting from 0
    const replayPrompts: string[] = [];
    const ext2 = createMemoryExtraction({
      store, threadId: "t", budget, getMessages: async () => messages, updated() {},
      model: new MockLanguageModelV3({
        doGenerate: async (req) => {
          replayPrompts.push(JSON.stringify(req.prompt));
          return mockGen({ proposals: [], outcomes: [{ messageId: "big", status: "no_memory" }] });
        },
      }),
    });
    try {
      ext2.idle();
      await settle(() => !ext2.diagnostics().running && ext2.diagnostics().pendingSegments === 0 && replayPrompts.length >= 2);
    } finally { await ext2.close(); }

    for (const p of replayPrompts) assert.doesNotMatch(p, /PART_ONE_/);
    assert.match(replayPrompts[0]!, /PART_TWO_/);
    assert.match(replayPrompts.at(-1)!, /PART_THREE_/);
    const finishedDoc = await store.readV7!();
    assert.ok(finishedDoc.ok);
    assert.deepEqual(finishedDoc.value.progress.find((p) => p.threadId === "t")?.pending, []);

    // Input-too-large on fragment 2 also keeps offset > 0 when parking
    const lRoot = await makeDir();
    const lStore = createMemoryStore(join(lRoot, "memory.json"), null);
    const lMsgs: UIMessage[] = [userMsg("big", text)];
    const lInitDoc = await lStore.readV7!();
    assert.ok(lInitDoc.ok);
    const lHash = hashCanonicalJson(JSON.parse(JSON.stringify(lMsgs)));
    const lSeed = await lStore.writeV7!([], undefined, {
      expectedProgress: null,
      progress: {
        threadId: "t", projectId: null, throughMessageId: null, prefixHash: null, retry: null,
        pending: [{ messageId: "big", prefixHash: lHash, offset: savedOffset! }],
      },
      automatic: true, sourceOrder: ["big"],
    });
    assert.ok(lSeed.ok);
    let largeModelCalls = 0;
    const tightBudget = { ...budget, contextWindowTokens: 1_500, maxOutputTokens: 200, safetyMarginTokens: 100, inputBudgetTokens: 1_200, summaryMaxOutputTokens: 1_100 };
    const extLarge = createMemoryExtraction({
      store: lStore, threadId: "t", budget: tightBudget, getMessages: async () => lMsgs, updated() {},
      model: new MockLanguageModelV3({ doGenerate: async () => { largeModelCalls += 1; return mockGen({ proposals: [], outcomes: [] }); } }),
    });
    try {
      extLarge.idle();
      await settle(() => !extLarge.diagnostics().running && extLarge.diagnostics().completed >= 1);
    } finally { await extLarge.close(); }
    assert.equal(largeModelCalls, 0);
    const lAfter = await lStore.readV7!();
    assert.ok(lAfter.ok);
    const lProg = lAfter.value.progress.find((p) => p.threadId === "t");
    assert.equal(lProg?.throughMessageId, "big");
    assert.equal(lProg?.pending[0]?.offset, savedOffset);

    // Changing message text changes prefixHash and refuses to reuse stale offset
    let mismatchCalls = 0;
    const extMismatch = createMemoryExtraction({
      store: lStore, threadId: "t", budget, getMessages: async () => [userMsg("big", "MUTATED_" + text)], updated() {},
      model: new MockLanguageModelV3({ doGenerate: async () => { mismatchCalls += 1; return mockGen({ proposals: [], outcomes: [] }); } }),
    });
    try {
      extMismatch.idle();
      await settle(() => !extMismatch.diagnostics().running && Boolean(extMismatch.diagnostics().error));
      assert.match(extMismatch.diagnostics().error ?? "", /MEMORY_CURSOR_MISMATCH/);
      assert.equal(mismatchCalls, 0);
    } finally { await extMismatch.close(); }
  });
});

describe("V7MemoryStore terminal tombstone eviction", () => {
  const makeEntry = (overrides: Partial<V7Entry> & { id: string }): V7Entry => ({
    revision: 1,
    text: `entry-${overrides.id}`,
    uncertain: false,
    category: "note",
    scope: { kind: "user" },
    pinned: false,
    state: "active",
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    sources: [{ kind: "manual" }],
    replaces: [],
    supersededBy: null,
    withdrawal: null,
    ...overrides,
  });

  const baseDoc = (entries: V7Entry[], extra: Partial<V7Document> = {}): V7Document => ({
    version: 7,
    lastWrittenAt: "2026-10-20T00:00:00.000Z",
    entries,
    excludedSources: [],
    progress: [],
    suppressed: [],
    library: { revision: 0, folders: [], documents: [] },
    importReceipts: [],
    ...extra,
  });

  it("evicts oldest unreferenced tombstones deterministically while preserving active, disabled, and metadata", async () => {
    const root = await makeDir();
    const file = join(root, "memory.json");
    const activeEntries = Array.from({ length: 49 }, (_, i) => makeEntry({ id: `a-${i}` }));
    const disabledEntry = makeEntry({ id: "disabled-1", state: "disabled", updatedAt: "2020-01-01T00:00:00.000Z" });
    // Oldest three tombstones exercise timezone-offset comparison, createdAt tie-break, and id tie-break.
    const oldest = makeEntry({ id: "t-z-oldest", state: "retracted", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T08:00:00.000+08:00" });
    const secondOldest = makeEntry({ id: "t-a-second", state: "superseded", createdAt: "2026-01-01T00:00:01.000Z", updatedAt: "2026-01-01T01:00:00.000Z" });
    const thirdOldest = makeEntry({ id: "t-b-third", state: "retracted", createdAt: "2026-01-01T00:00:01.000Z", updatedAt: "2026-01-01T01:00:00.000Z" });
    const otherTombstones = Array.from({ length: 459 }, (_, i) => makeEntry({
      id: `t-${String(i).padStart(3, "0")}`,
      state: i % 2 === 0 ? "superseded" : "retracted",
      createdAt: "2026-02-01T00:00:00.000Z",
      updatedAt: new Date(Date.parse("2026-02-01T00:00:00.000Z") + i * 1000).toISOString(),
    }));
    const excludedSources = [{ threadId: "t-ex", messageId: "m-ex" }];
    const suppressed = [{ threadId: "t-sup", messageId: "m-sup", scope: { kind: "user" as const }, identity: { subject: "user", attribute: "city" } }];
    const progress: V7Document["progress"] = [{ threadId: "t-prog", projectId: "p1", throughMessageId: "m1", prefixHash: "h1", pending: [], retry: null }];
    const importReceipts: V7Document["importReceipts"] = [{
      operationId: "op-1", requestHash: "a".repeat(64), threadId: "t-imp", projectId: "p1",
      items: [{ id: "a-0", status: "saved" }], committedAt: "2026-10-01T00:00:00.000Z",
    }];

    await writeFile(file, JSON.stringify(baseDoc(
      [...activeEntries, disabledEntry, oldest, secondOldest, thirdOldest, ...otherTombstones],
      { excludedSources, suppressed, progress, importReceipts },
    )));

    const store = new V7MemoryStore(file, "p1");
    const autoWrite = await store.writeV7([change("自动新增")], undefined, { automatic: true, now: new Date("2026-10-21T00:00:00.000Z") });
    assert.equal(autoWrite.ok, true);
    const afterAuto = validateV7MemoryDocument(JSON.parse(await readFile(file, "utf8")));
    assert.equal(afterAuto.entries.length, 511);
    assert.equal(afterAuto.entries.some(e => e.id === oldest.id), false);
    assert.equal(afterAuto.entries.some(e => e.id === secondOldest.id), false);
    assert.equal(afterAuto.entries.some(e => e.id === thirdOldest.id), true);

    const explicit1 = await store.writeV7([change("显式1")], undefined, { now: new Date("2026-10-21T00:01:00.000Z") });
    assert.equal(explicit1.ok, true);
    const afterExp1 = validateV7MemoryDocument(JSON.parse(await readFile(file, "utf8")));
    assert.equal(afterExp1.entries.length, 512);
    assert.equal(afterExp1.entries.some(e => e.id === thirdOldest.id), true);

    const explicit2 = await store.writeV7([change("显式2")], undefined, { now: new Date("2026-10-21T00:02:00.000Z") });
    assert.equal(explicit2.ok, true);
    const afterExp2 = validateV7MemoryDocument(JSON.parse(await readFile(file, "utf8")));
    assert.equal(afterExp2.entries.length, 512);
    assert.equal(afterExp2.entries.some(e => e.id === thirdOldest.id), false);
    assert.equal(afterExp2.entries.some(e => e.id === disabledEntry.id && e.state === "disabled"), true);
    for (const active of activeEntries) assert.equal(afterExp2.entries.some(e => e.id === active.id && e.state === "active"), true);
    assert.deepEqual(afterExp2.excludedSources, excludedSources);
    assert.deepEqual(afterExp2.suppressed, suppressed);
    assert.deepEqual(afterExp2.progress, progress);
    assert.deepEqual(afterExp2.importReceipts, importReceipts);

    // confirmImport and changeLibrary also evict oldest tombstones under pressure
    const prev = await store.previewImport([{ text: "导入项", kind: "note", scope: { kind: "user" } }]);
    assert.equal(prev.ok, true);
    if (!prev.ok) throw new Error("preview failed");
    const imported = await store.confirmImport({ operationId: "imp-evict", snapshot: prev.value.snapshot, entries: [{ text: "导入项", kind: "note", scope: { kind: "user" } }] }, "t-imp");
    assert.equal(imported.ok, true);
    const docAfterImport = validateV7MemoryDocument(JSON.parse(await readFile(file, "utf8")));
    assert.equal(docAfterImport.entries.length, 512);
    assert.equal(docAfterImport.entries.some(e => e.id === "t-000"), false);

    const libSaved = await store.changeLibrary({ operation: "save-document", expectedRevision: docAfterImport.library.revision, id: randomUUID(), title: "新文档", folderId: null, text: "文档内容", entries: [] });
    assert.equal(libSaved.ok, true);
    const docAfterLib = validateV7MemoryDocument(JSON.parse(await readFile(file, "utf8")));
    assert.equal(docAfterLib.entries.length, 512);
    assert.equal(docAfterLib.entries.some(e => e.id === "t-001"), false);
  });

  it("rejects full active writes and reservation breaches while allowing 512/512 mergeV7 of 3 entries down to 510 active", async () => {
    const root = await makeDir();
    const file = join(root, "memory.json");
    const mergeId = { subject: "user", attribute: "pref", value: "concise" };
    const m1 = makeEntry({ id: "m-1", category: "preference", identity: mergeId, text: "回答要简洁，直接给结论，不要客套", createdAt: "2026-01-01T00:00:00.000Z" });
    const m2 = makeEntry({ id: "m-2", category: "preference", identity: mergeId, text: "回答要简洁，直接给结论，不要废话", createdAt: "2026-01-02T00:00:00.000Z" });
    const m3 = makeEntry({ id: "m-3", category: "preference", identity: mergeId, text: "回答要简洁，直接给结论，少用铺垫", createdAt: "2026-01-03T00:00:00.000Z" });
    const fillers = Array.from({ length: 508 }, (_, i) => makeEntry({ id: `f-${i}` }));
    const singleTombstone = makeEntry({ id: "t-only", state: "retracted" });

    // 511 active + 1 tombstone: automatic write must still fail closed and leave file untouched
    const reserveRaw = JSON.stringify(baseDoc([m1, m2, m3, ...fillers, singleTombstone]));
    await writeFile(file, reserveRaw);
    const store = new V7MemoryStore(file, null);
    const autoReserve = await store.writeV7([change("越界自动")], undefined, { automatic: true });
    assert.equal(autoReserve.ok, false);
    if (!autoReserve.ok) assert.equal(autoReserve.error.code, "MEMORY_LIMIT_EXCEEDED");
    assert.equal(await readFile(file, "utf8"), reserveRaw);

    // 512 active: explicit add fails closed with MEMORY_LIMIT_EXCEEDED
    const fullEntries = [m1, m2, m3, ...fillers, makeEntry({ id: "f-508" })];
    const fullRaw = JSON.stringify(baseDoc(fullEntries));
    await writeFile(file, fullRaw);
    const addFull = await store.writeV7([change("显式满额")]);
    assert.equal(addFull.ok, false);
    if (!addFull.ok) assert.equal(addFull.error.code, "MEMORY_LIMIT_EXCEEDED");
    assert.equal(await readFile(file, "utf8"), fullRaw);

    // 512 active: mergeV7 of 3 entries supersedes members, evicts 1 oldest member, and leaves 510 active
    const merged = await store.mergeV7({
      members: [{ id: m1.id, revision: 1 }, { id: m2.id, revision: 1 }, { id: m3.id, revision: 1 }],
      text: "回答要简洁，直接给结论，不要客套，不要废话，少用铺垫",
    });
    assert.equal(merged.ok, true);
    if (!merged.ok) throw new Error("merge failed");
    const afterMerge = validateV7MemoryDocument(JSON.parse(await readFile(file, "utf8")));
    assert.equal(afterMerge.entries.length, 512);
    assert.equal(afterMerge.entries.filter(e => e.state === "active").length, 510);
    assert.equal(afterMerge.entries.some(e => e.id === m1.id), false);
    const mergedEntry = afterMerge.entries.find(e => e.id === merged.value.id)!;
    assert.deepEqual(mergedEntry.replaces, []);

    const beforeUndo = await readFile(file, "utf8");
    const undoMerged = await store.writeV7([{ operation: "undo", id: mergedEntry.id, expectedRevision: mergedEntry.revision, source: { kind: "manual" } }]);
    assert.equal(undoMerged.ok, false);
    if (!undoMerged.ok) assert.equal(undoMerged.error.code, "MEMORY_REVISION_CONFLICT");
    assert.equal(await readFile(file, "utf8"), beforeUndo);
  });

  it("never evicts tombstones referenced by library documents and fails closed when no unreferenced tombstones exist", async () => {
    const root = await makeDir();
    const file = join(root, "memory.json");
    const protectedTombstone = makeEntry({
      id: "doc-tomb",
      category: "document",
      scope: { kind: "project", projectId: "p1" },
      state: "superseded",
      updatedAt: "2020-01-01T00:00:00.000Z",
    });
    const active = Array.from({ length: 511 }, (_, i) => makeEntry({ id: `a-${i}` }));
    const rawProtected = JSON.stringify(baseDoc([protectedTombstone, ...active], {
      library: { revision: 1, folders: [], documents: [{ id: randomUUID(), title: "归档文档", folderId: null, entryIds: [protectedTombstone.id], scope: { kind: "project", projectId: "p1" } }] },
    }));
    await writeFile(file, rawProtected);

    const store = new V7MemoryStore(file, "p1");
    const prev = await store.previewImport([{ text: "导入失败项", kind: "note", scope: { kind: "user" } }]);
    assert.equal(prev.ok, true);
    if (!prev.ok) throw new Error("preview failed");

    for (const res of [
      await store.writeV7([change("禁止挤掉")]),
      await store.writeV7([change("禁止自动挤掉")], undefined, { automatic: true }),
      await store.confirmImport({ operationId: "imp-blocked", snapshot: prev.value.snapshot, entries: [{ text: "导入失败项", kind: "note", scope: { kind: "user" } }] }, "t"),
      await store.changeLibrary({ operation: "save-document", expectedRevision: 1, id: randomUUID(), title: "新文档", folderId: null, text: "内容", entries: [] }),
    ]) {
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.error.code, "MEMORY_LIMIT_EXCEEDED");
    }
    assert.equal(await readFile(file, "utf8"), rawProtected);

    // When an unreferenced newer tombstone exists alongside the older library-referenced tombstone, evict only the unreferenced one
    const unrefNewer = makeEntry({ id: "t-unref", state: "retracted", updatedAt: "2026-09-01T00:00:00.000Z" });
    await writeFile(file, JSON.stringify(baseDoc([protectedTombstone, unrefNewer, ...active.slice(0, 510)], {
      library: { revision: 1, folders: [], documents: [{ id: randomUUID(), title: "归档文档", folderId: null, entryIds: [protectedTombstone.id], scope: { kind: "project", projectId: "p1" } }] },
    })));
    const added = await store.writeV7([change("仅淘汰未引用")]);
    assert.equal(added.ok, true);
    const parsed = validateV7MemoryDocument(JSON.parse(await readFile(file, "utf8")));
    assert.equal(parsed.entries.some(e => e.id === protectedTombstone.id), true);
    assert.equal(parsed.entries.some(e => e.id === unrefNewer.id), false);
  });

  it("prunes evicted IDs from replaces and makes undo fail closed without partial resurrection or dangling IDs", async () => {
    const root = await makeDir();
    const file = join(root, "memory.json");
    const tOld = makeEntry({ id: "t-old", state: "superseded", supersededBy: "a-rep", updatedAt: "2026-01-01T00:00:00.000Z" });
    const aRep = makeEntry({ id: "a-rep", state: "active", replaces: [tOld.id] });
    const tMerge1 = makeEntry({ id: "t-m1", state: "superseded", supersededBy: "a-merge", updatedAt: "2026-01-02T00:00:00.000Z" });
    const tMerge2 = makeEntry({ id: "t-m2", state: "superseded", supersededBy: "a-merge", updatedAt: "2026-09-01T00:00:00.000Z" });
    const aMerge = makeEntry({ id: "a-merge", state: "active", replaces: [tMerge1.id, tMerge2.id] });
    const fillers = Array.from({ length: 507 }, (_, i) => makeEntry({ id: `f-${i}` }));
    await writeFile(file, JSON.stringify(baseDoc([tOld, aRep, tMerge1, tMerge2, aMerge, ...fillers])));

    const store = new V7MemoryStore(file, null);
    // Automatic write needs 2 free slots, evicting tOld and tMerge1 while keeping tMerge2
    const autoAdd = await store.writeV7([change("触发双淘汰")], undefined, { automatic: true });
    assert.equal(autoAdd.ok, true);
    const rawAfter = await readFile(file, "utf8");
    const doc = validateV7MemoryDocument(JSON.parse(rawAfter));
    const entryIds = new Set(doc.entries.map(e => e.id));
    assert.equal(entryIds.has(tOld.id), false);
    assert.equal(entryIds.has(tMerge1.id), false);
    assert.equal(entryIds.has(tMerge2.id), true);
    for (const entry of doc.entries) {
      for (const refId of entry.replaces) assert.equal(entryIds.has(refId), true);
    }
    assert.deepEqual(doc.entries.find(e => e.id === aRep.id)!.replaces, []);
    assert.deepEqual(doc.entries.find(e => e.id === aMerge.id)!.replaces, []);

    for (const id of [aRep.id, aMerge.id]) {
      const undoRes = await store.writeV7([{ operation: "undo", id, expectedRevision: 1, source: { kind: "manual" } }]);
      assert.equal(undoRes.ok, false);
      if (!undoRes.ok) assert.equal(undoRes.error.code, "MEMORY_REVISION_CONFLICT");
    }
    assert.equal(await readFile(file, "utf8"), rawAfter);
  });
});
