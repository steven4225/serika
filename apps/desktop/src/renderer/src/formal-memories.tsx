import React, { useCallback, useEffect, useId, useRef, useState } from "react";
import type {
  FormalMemory, MemoryAction, MemoryLibraryAction, MemoryLibraryDocument,
  MemoryLibraryView, MemoryMaintenance, MemoryPage, MemoryReferenceSnapshot, MemorySource,
} from "@serika/assistant";
import { memoryConsolidationFailureText } from "@serika/assistant/browser";
import { FileText, Folder, FolderOpen, MoreHorizontal, Plus, RotateCw, Upload } from "lucide-react";
import { memoryErrorText, type AppInfo } from "../../shared/ui-contract.js";
import { MessageContent } from "./markdown.js";
import { FailureAlert } from "./personal/conversation.js";
import { PageHeader } from "./personal/today.js";

export interface MemoryCardEntry {
  id: string; preview: string; truncated?: boolean; updatedAt?: string | null; createdAt?: string | null;
  kind?: string; enabled?: boolean; status?: string; expiresAt?: string | null;
  sourceKinds?: readonly { kind: "manual" | "conversation" }[];
}

export function isCurrentMemory(entry: MemoryCardEntry, now: Date): boolean {
  if (entry.enabled === false || entry.status === "disabled") return false;
  if (entry.expiresAt && (!Number.isFinite(Date.parse(entry.expiresAt)) || Date.parse(entry.expiresAt) <= now.getTime())) return false;
  return true;
}

export function memorySourcePhrase(sources: readonly { kind: "manual" | "conversation" }[]): string {
  if (sources.length === 0) return "来源未附带";
  const labels = sources.map((s) => s.kind === "conversation" ? "对话" : "手动记录");
  return sources.length === 1 ? `来自${labels[0]}` : `多条来源：${labels.join("、")}`;
}

export function memoryItemTitle(preview: string): string {
  const line = preview.split(/\r?\n/).map((part) => part.trim()).find(Boolean) ?? "未命名";
  const plain = line.replace(/^#{1,6}\s+/, "").replace(/^[-*]\s+/, "");
  const chars = Array.from(plain);
  return chars.length > 32 ? `${chars.slice(0, 32).join("")}…` : plain || "未命名";
}

export function memoryUpdatedLabel(iso: string | null | undefined, now: Date): string {
  if (!iso) return "更新时间未记录";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "更新时间未记录";
  const day = (v: Date) => new Date(v.getFullYear(), v.getMonth(), v.getDate()).getTime();
  const diff = Math.round((day(now) - day(date)) / 86_400_000);
  if (diff <= 0) return "更新于 今天";
  if (diff === 1) return "更新于 昨天";
  if (diff === 2) return "更新于 前天";
  return diff < 30 ? `更新于 ${diff} 天前` : `更新于 ${date.getMonth() + 1}月${date.getDate()}日`;
}

const CONSOLIDATION_LABELS = {
  off: "记忆自动整理：关", backlog: "等待记忆整理", running: "正在整理记忆",
  failed: "记忆整理失败", idle: "没有待整理的新增记忆材料",
};

export function consolidationStatusLabel(enabled: boolean, maintenance: MemoryMaintenance | null, error: string): string {
  if (!enabled) return "记忆未启用";
  if (error) return "记忆整理状态读取失败";
  if (!maintenance) return "正在读取记忆状态…";
  if (maintenance.extraction?.pendingSegments) return `有 ${maintenance.extraction.pendingSegments} 段没整理`;
  if (maintenance.consolidation.state === "failed" && maintenance.consolidation.error) return memoryConsolidationFailureText(maintenance.consolidation.error);
  return CONSOLIDATION_LABELS[maintenance.consolidation.state];
}

export function MemoryConsolidationNotice({ enabled, busy, running = false, quiet = false, refreshToken, onOpen }: {
  enabled: boolean; busy: boolean; running?: boolean; quiet?: boolean; refreshToken: number; onOpen: () => void;
}) {
  const [maintenance, setMaintenance] = useState<MemoryMaintenance | null>(null);
  const [error, setError] = useState("");
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    setMaintenance(null);
    void window.runloom.getMemoryMaintenance().then((result) => {
      if (cancelled) return;
      if (result.ok) {
        setMaintenance(result.value);
        setError("");
      } else {
        setMaintenance(null);
        setError(`${result.error.code}: ${result.error.message}`);
      }
    }).catch((cause) => {
      if (!cancelled) {
        setMaintenance(null);
        setError(String(cause));
      }
    });
    return () => { cancelled = true; };
  }, [enabled, busy, refreshToken]);
  if (!enabled) return null;
  const consolidation = maintenance?.consolidation;
  if (quiet && !running && !error && consolidation?.state !== "failed") return null;
  if (!running && !error && consolidation?.state !== "failed" && consolidation?.state !== "backlog" && consolidation?.state !== "running") return null;
  const title = running ? CONSOLIDATION_LABELS.running : consolidationStatusLabel(enabled, maintenance, error);
  return <div className="memory-consolidation">
    <div className="attention-summary" role="status">
      <span>{title}{consolidation?.state === "backlog" && consolidation.backlogCount !== undefined ? `（${consolidation.backlogCount} 条取材范围内消息）` : ""}</span>
      <button className="ghost" onClick={onOpen}>查看记忆</button>
    </div>
    {consolidation?.error ? <p className="error" role="alert">{memoryConsolidationFailureText(consolidation.error)}</p> : null}
  </div>;
}

const EXTRACTION_STAGES = { prepare: "准备", extract: "抽取", validate: "校验", save: "保存" };

export function MemoryExtractionFailures({ maintenance }: { maintenance: MemoryMaintenance | null }) {
  const failures = maintenance?.failures ?? [];
  if (!failures.length && !maintenance?.failureLogError && !maintenance?.storageError) return null;
  return <details className="memory-extraction-failures"><summary>记忆整理失败记录（{failures.length}）</summary>
    <p className="hint">当前对话、当前项目的本地记录，重启后仍可查看。</p>
    {maintenance?.storageError ? <p role="alert" className="error">记忆文件读取失败，条目数量未知：{maintenance.storageError.code} · {maintenance.storageError.message}</p> : null}
    {maintenance?.failureLogError ? <p role="alert" className="error">{maintenance.failureLogError}</p> : null}
    {[...failures].reverse().map((failure, index) => <section key={`${failure.at}:${index}`}>
      <p><time dateTime={failure.at}>{new Date(failure.at).toLocaleString()}</time> · {EXTRACTION_STAGES[failure.stage]}失败</p>
      <p>{failure.message}</p>
      <details><summary>诊断详情</summary><p>错误代码：<code>{failure.code}</code></p><p>Thread：<code>{failure.threadId}</code></p><p>项目：<code>{failure.projectId ?? "无项目"}</code></p></details>
    </section>)}
  </details>;
}

export function MemoryExtractionFailureHistory({ enabled, refreshToken, busy, initialMaintenance = null }: { enabled: boolean; refreshToken: number; busy: boolean; initialMaintenance?: MemoryMaintenance | null | undefined }) {
  const [maintenance, setMaintenance] = useState<MemoryMaintenance | null>(enabled ? initialMaintenance : null);
  useEffect(() => {
    let current = true;
    if (!enabled) {
      setMaintenance(null);
      return;
    }
    void window.runloom.getMemoryMaintenance()
      .then((result) => { if (current) setMaintenance(result.ok ? result.value : null); })
      .catch(() => { if (current) setMaintenance(null); });
    return () => { current = false; };
  }, [enabled, refreshToken, busy]);
  return <MemoryExtractionFailures maintenance={maintenance} />;
}

type RunMemoryReference = MemoryReferenceSnapshot & { runId: string };
const MATCH_REASONS = { pinned: "显式固定", snapshot: "固定快照" } as const;

export function MemoryReferenceDetails({ reference, hideEmpty = false }: { reference: RunMemoryReference; hideEmpty?: boolean }) {
  if (hideEmpty && reference.selected.length === 0 && !reference.truncated) return null;
  return <details className="memory-references"><summary>本轮参考记忆 · {reference.selected.length} 条</summary>
    <p className="hint">本轮最近一次上下文准备选定的版本，不是模型自报，也不代表现在仍是该版本。旧摘要里的引用不算本轮选中。</p>
    <div className="hint">Run {reference.runId} · 准备于 {reference.preparedAt}</div>
    {reference.referenceBytes === undefined ? null : <p className="hint">记忆与待续引用共 {reference.referenceBytes} 字节。</p>}
    {reference.selected.map((entry) => <div className="memory-reference-item" key={entry.id}>
      <div className="hint">记忆 {entry.id} · revision {entry.revision} · {MATCH_REASONS[entry.reason]}</div>
      <pre className="memory-text">{entry.text}</pre>
    </div>)}
    {reference.selected.length === 0 ? <p className="hint">本轮没有选中记忆；不代表记忆库为空。</p> : null}
    {reference.truncated ? <p className="hint">固定快照达到注入预算；其余条目可按需读取。</p> : null}
  </details>;
}

export function MemoryReferences({ refreshToken, runId, starting, hideEmpty = false }: { refreshToken: number; runId: string | null; starting: boolean; hideEmpty?: boolean }) {
  const [reference, setReference] = useState<RunMemoryReference | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let disposed = false;
    setReference(null);
    setError(false);
    if (!starting) {
      void window.runloom.getMemoryReferences()
        .then((value) => { if (!disposed && (runId === null || value?.runId === runId)) setReference(value); })
        .catch(() => { if (!disposed) setError(true); });
    }
    return () => { disposed = true; };
  }, [refreshToken, runId, starting]);
  if (error) return <p className="hint">本轮参考记忆读取失败，不代表未引用。</p>;
  return reference ? <MemoryReferenceDetails reference={reference} hideEmpty={hideEmpty} /> : null;
}

export const memorySetupNeeded = (info: AppInfo): boolean => !info.memory.enabled || !info.memory.autoConsolidate;
export const memorySetupChanges = (info: AppInfo): string[] => [
  ...(!info.memory.enabled ? ["启用正式记忆的读取与来源记录"] : []),
  ...(!info.memory.autoConsolidate ? ["启用对话结束后的增量整理"] : []),
];

export function MemorySetup({ info, busy }: { info: AppInfo; busy: boolean }) {
  const [preview, setPreview] = useState(false);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  if (!memorySetupNeeded(info)) return <p className="settings-note">自动整理已开启。保存后可查看来源和撤回。</p>;
  const confirm = async () => {
    if (busy || working || !preview) return;
    setWorking(true);
    setError("");
    try {
      await window.runloom.enableMemory();
      setPreview(false);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setWorking(false);
    }
  };
  return <section className="setting-block memory-setup" aria-label="日用记忆设置">
    <div className="setting-head">
      <strong>日用记忆设置</strong>
      {!preview ? <button type="button" className="btn-primary" disabled={busy || !info.workspaceRoot || !info.configPath} onClick={() => setPreview(true)}>设置日用记忆</button> : null}
    </div>
    <p className="hint">开启长期记忆与对话后自动整理。</p>
    {preview ? <div className="memory-setup-preview" role="group" aria-label="记忆配置变更预览">
      <strong>确认修改当前配置</strong>
      <p className="hint">配置文件：<code>{info.configPath}</code></p>
      <ul>{memorySetupChanges(info).map((change) => <li key={change}>{change}</li>)}</ul>
      <p className="hint">记忆整理会使用当前模型，产生费用。</p>
      <p className="hint">只从已提交的用户原话沉淀，保留来源与版本。模型会筛选长期信息；有歧义或冲突时仍需要你判断。程序会拦截已识别的凭据与拒绝保存表达，但无法保证识别所有敏感信息；敏感消息请勾选“本条不存入记忆”。写入后可以查看和撤回。</p>
      <p className="hint">不会搬动旧对话或修改其他模块；启用后重新加载当前会话。</p>
      <div className="actions">
        <button type="button" className="btn-primary" disabled={busy || working} onClick={() => void confirm()}>{working ? "正在应用…" : "确认启用"}</button>
        <button type="button" className="btn-secondary" disabled={working} onClick={() => {
          setPreview(false);
          setError("");
        }}>暂不修改</button>
      </div>
    </div> : null}
    {!info.workspaceRoot ? <p className="hint">请先在当前配置中设置 projectDirectory，再重启。不会自动换到另一个工作区。</p> : null}
    {!info.configPath ? <p className="hint">当前没有可修改的配置文件。</p> : null}
    {error ? <p className="error" role="alert">{error}。请核对当前配置后重试。</p> : null}
  </section>;
}

function MemorySources({ sources }: { sources: readonly MemorySource[] }) {
  return <section className="memory-sources">
    <p className="memory-source-line">{memorySourcePhrase(sources)}</p>
    {sources.map((source, index) => <div key={index}>
      {source.kind === "conversation" ? <blockquote className="memory-text">{source.quote}</blockquote> : <p className="hint">{source.kind === "manual" ? "用户手动记录或修改" : "旧格式迁入，未附原话"}</p>}
    </div>)}
  </section>;
}

export function CurrentMemoryDetails({ current }: { current: FormalMemory }) {
  return <section className="memory-current-content">
    {current.uncertain ? <p className="hint">不确定：原话包含互相矛盾的表述，可以编辑纠正。</p> : null}
    {current.text ? <MessageContent text={current.text} /> : <p className="hint">这条记忆当前不生效，可以删除。</p>}
    <p className="hint">工作区记忆</p>
    {current.source ? <details><summary>来源</summary><MemorySources sources={[current.source]} /></details> : null}
  </section>;
}

export function detailWriteIsStale(started: { request: number; id: string | null }, now: { request: number; id: string | null }): boolean {
  return started.request !== now.request || started.id !== now.id;
}

export function FormalMemories({ enabled, controllerIdle, refreshToken }: { enabled: boolean; controllerIdle: boolean; refreshToken: number }) {
  const [page, setPage] = useState<MemoryPage | null>(null);
  const [current, setCurrent] = useState<FormalMemory | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [editText, setEditText] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [maintenance, setMaintenance] = useState<MemoryMaintenance | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [listError, setListError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const sequence = useRef(0);
  const detailSequence = useRef(0);
  const mutation = useRef(false);
  const now = new Date();

  const load = useCallback(async () => {
    const request = ++sequence.current;
    try {
      const result = await window.runloom.getMemoryMaintenance();
      if (request === sequence.current) setMaintenance(result.ok ? result.value : null);
    } catch {
      if (request === sequence.current) setMaintenance(null);
    }
    const entries: MemoryPage["entries"] = [];
    let start = 0;
    let truncated = false;
    try {
      for (let pageIndex = 0; pageIndex < 8; pageIndex += 1) {
        const result = await window.runloom.listMemories({ offset: start, limit: 50 });
        if (request !== sequence.current) return;
        if (!result.ok) {
          setPage(null);
          setListError(memoryErrorText(result.error));
          return;
        }
        entries.push(...result.value.entries);
        const next = result.value.nextOffset;
        if (next === null) break;
        if (next <= start || pageIndex === 7) {
          truncated = true;
          break;
        }
        start = next;
      }
      if (request !== sequence.current) return;
      setPage({ entries, nextOffset: truncated ? start : null });
      setListError(null);
    } catch {
      if (request === sequence.current) {
        setPage(null);
        setListError("记忆读取失败，请重新加载");
      }
    }
  }, []);

  const open = useCallback(async (id: string) => {
    const request = ++detailSequence.current;
    setOpenId(id);
    setCurrent(null);
    setEditText(null);
    setConfirmDelete(false);
    setError(null);
    try {
      const result = await window.runloom.getMemory(id);
      if (request !== detailSequence.current) return;
      if (!result.ok) {
        setError(memoryErrorText(result.error));
        return;
      }
      setCurrent(result.value);
    } catch {
      if (request === detailSequence.current) setError("详情读取失败，请重新加载");
    }
  }, []);

  useEffect(() => {
    if (!enabled) return;
    void load();
    return () => { ++sequence.current; };
  }, [enabled, refreshToken, load]);

  const seenRefresh = useRef(refreshToken);
  useEffect(() => {
    if (seenRefresh.current === refreshToken) return;
    seenRefresh.current = refreshToken;
    if (openId !== null && enabled && !mutation.current) void open(openId);
  }, [refreshToken, openId, enabled, open]);

  const ready = current !== null && controllerIdle && !busy;
  async function apply(action: MemoryAction, done: string) {
    if (!ready || mutation.current) return;
    const started = { request: detailSequence.current, id: openId };
    mutation.current = true;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await window.runloom.applyMemoryAction(action);
      const stale = detailWriteIsStale(started, { request: detailSequence.current, id: openId });
      if (!result.ok) {
        if (!stale) setError(`${memoryErrorText(result.error)}不会自动重试。`);
        return;
      }
      if (stale) {
        await load();
        return;
      }
      setNotice(done);
      if (result.value) {
        setCurrent(result.value);
        setEditText(null);
      } else {
        setCurrent(null);
        setOpenId(null);
        setConfirmDelete(false);
      }
      await load();
    } catch {
      if (!detailWriteIsStale(started, { request: detailSequence.current, id: openId })) {
        setError("保存结果未确认，请重新加载核对；不要直接重复操作。");
      }
    } finally {
      mutation.current = false;
      setBusy(false);
    }
  }

  function back() {
    ++detailSequence.current;
    setOpenId(null);
    setCurrent(null);
    setEditText(null);
    setConfirmDelete(false);
    setError(null);
  }

  if (!enabled) return <p className="hint">记忆还没开启。开启后，聊天里记住的内容会显示在这里。</p>;
  const entries = page?.entries ?? [];
  if (openId !== null) {
    return <section className="formal-memories">
      <div className="memory-detail">
        <PageHeader title="记忆详情" back={{ label: "返回记忆列表", onBack: back }} />
        {error ? <FailureAlert text={error} /> : null}
        {notice ? <p className="hint" role="status">{notice}</p> : null}
        {current === null ? (error ? <button className="ghost" onClick={() => void open(openId)}>重新读取</button> : <p className="hint">读取中…</p>) : <>
          <p className="memory-updated">{memoryUpdatedLabel(current.updatedAt ?? current.createdAt, now)}</p>
          {editText === null ? <CurrentMemoryDetails current={current} /> : <>
            <label className="memory-label" htmlFor="formal-memory-text">记忆内容</label>
            <textarea id="formal-memory-text" className="formal-memory-editor" value={editText} disabled={!ready} onChange={(e) => setEditText(e.target.value)} />
          </>}
          {confirmDelete ? <section className="memory-delete-confirm" role="alertdialog" aria-label="确认删除">
            <p className="error">删除后不能撤销。旧对话不会因此删除。</p>
            <div className="actions">
              <button className="ghost" disabled={busy} onClick={() => setConfirmDelete(false)}>取消</button>
              <button className="btn-danger" disabled={!ready} onClick={() => void apply({ id: current.id, expectedRevision: current.revision ?? 1, operation: "delete" }, "已删除这条记忆。")}>确认删除</button>
            </div>
          </section> : editText !== null ? <div className="actions">
            <button className="ghost" disabled={busy} onClick={() => setEditText(null)}>取消</button>
            <button className="btn-primary" disabled={!ready || !editText.trim() || editText === current.text} onClick={() => void apply({ id: current.id, expectedRevision: current.revision ?? 1, operation: "correct", text: editText }, "已保存。")}>保存</button>
          </div> : <div className="memory-quick-actions">
            <button type="button" className="ghost" disabled={!ready || !current.text} onClick={() => {
              setNotice(null);
              setEditText(current.text);
            }}>编辑</button>
            <button type="button" className="ghost" disabled={!ready} onClick={() => {
              setNotice(null);
              setConfirmDelete(true);
            }}>删除</button>
          </div>}
        </>}
      </div>
    </section>;
  }

  return <section className="formal-memories">
    {listError ? <><FailureAlert text={listError} /><button className="ghost" onClick={() => void load()}>重新读取</button></> : null}
    {notice ? <p className="hint" role="status">{notice}</p> : null}
    {page === null && !listError ? <p className="hint">读取中…</p> : null}
    {page !== null && entries.length === 0 ? <p className="hint">还没有记住的内容。聊天时说出你的偏好，会记在这里。</p> : null}
    {maintenance && maintenance.stored !== null && maintenance.stored >= maintenance.capacity.entries * 0.9 ? <p role="status">记忆空间即将用满（{maintenance.stored}/{maintenance.capacity.entries}）。可以删除不再需要的记忆。</p> : null}
    <div className="memory-list">
      {entries.map((entry) => <button type="button" className="ghost memory-row" key={entry.id} onClick={() => void open(entry.id)}>
        <span className="memory-row-text">{entry.preview.trim() ? memoryItemTitle(entry.preview) : "记忆"}</span>
        {entry.uncertain ? <span className="hint">不确定</span> : null}
        {!isCurrentMemory(entry, now) ? <span className="hint">当前不生效</span> : null}
      </button>)}
    </div>
    {page?.nextOffset !== null && page?.nextOffset !== undefined ? <p className="hint">还有更多记忆没有载入。</p> : null}
  </section>;
}

type LibraryDraft = { id: string; title: string; folderId: string | null; text: string; entries: { id: string; revision: number }[]; expectedRevision: number };
type FolderDraft = { id: string; name: string; expectedRevision: number; operation: "create-folder" | "rename-folder" };

export async function readMemoryFile(file: File): Promise<{ title: string; text: string }> {
  if (!/\.(txt|md)$/i.test(file.name)) throw new Error("请选择 TXT 或 MD 文件");
  if (file.size > 64 * 1024) throw new Error("文档最多 64 KiB，请拆分后导入");
  const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer());
  if (!text.trim() || text.includes("\0")) throw new Error("请选择包含正文的 UTF-8 文本文件");
  return { title: file.name.replace(/\.(txt|md)$/i, "").slice(0, 160) || "未命名文档", text };
}

export function MemoryFolders({ library, onOpen }: { library: MemoryLibraryView; onOpen: (id: string | null) => void }) {
  return <div className="memory-library-grid">
    {[...library.folders, { id: null, name: "未归档" }].map((folder, index) => <button type="button" className="memory-folder-tile" key={folder.id ?? "unfiled"} onClick={() => onOpen(folder.id)}>
      <span className={`memory-folder-art memory-folder-color-${index % 4}`} aria-hidden="true"><Folder size={36} strokeWidth={1.4} /></span>
      <strong>{folder.name}</strong>
      <small>{library.documents.filter((document) => document.folderId === folder.id && document.active).length} 篇</small>
    </button>)}
  </div>;
}

export function MemoryLibraryPanel({ enabled, controllerIdle, refreshToken, onManage }: { enabled: boolean; controllerIdle: boolean; refreshToken: number; onManage?: (() => void) | undefined }) {
  const [library, setLibrary] = useState<MemoryLibraryView | null>(null);
  const [location, setLocation] = useState<{ kind: "home" } | { kind: "folder"; id: string | null }>({ kind: "home" });
  const [document, setDocument] = useState<MemoryLibraryDocument | null>(null);
  const [draft, setDraft] = useState<LibraryDraft | null>(null);
  const [folderDraft, setFolderDraft] = useState<FolderDraft | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [uncertain, setUncertain] = useState(false);
  const [changed, setChanged] = useState(false);
  const live = useRef(true);
  const mutation = useRef(false);
  const listRequest = useRef(0);
  const detailRequest = useRef(0);
  const picker = useRef<HTMLInputElement>(null);
  const menu = useRef<HTMLDetailsElement>(null);
  const initialRefresh = useRef(refreshToken);
  const folderId = location.kind === "folder" ? location.id : null;
  const folderName = folderId === null ? "未归档" : library?.folders.find((folder) => folder.id === folderId)?.name ?? "文件夹";
  const blocked = !controllerIdle || saving || !enabled;

  const load = useCallback(async () => {
    const request = ++listRequest.current;
    try {
      const result = await window.runloom.getMemoryLibrary();
      if (!live.current || request !== listRequest.current) return;
      if (result.ok) {
        setLibrary(result.value);
        return result.value;
      }
      setError(result.error.message);
    } catch {
      if (live.current && request === listRequest.current) setError("记忆读取失败，请重新加载");
    }
    return undefined;
  }, []);

  useEffect(() => {
    live.current = true;
    if (enabled) void load();
    return () => {
      live.current = false;
      ++listRequest.current;
      ++detailRequest.current;
    };
  }, [enabled, load]);

  useEffect(() => {
    if (initialRefresh.current === refreshToken) return;
    initialRefresh.current = refreshToken;
    if (!mutation.current && enabled) void load();
  }, [refreshToken, enabled, load]);

  const open = async (id: string) => {
    const request = ++detailRequest.current;
    setLoading(true);
    setError("");
    setNotice("");
    try {
      const result = await window.runloom.readMemoryDocument(id);
      if (!live.current || request !== detailRequest.current) return;
      if (!result.ok) {
        setError(result.error.message);
        return;
      }
      setDocument(result.value);
      setDraft(null);
      setChanged(false);
    } catch {
      if (live.current && request === detailRequest.current) setError("文档读取失败，请重试");
    } finally {
      if (live.current && request === detailRequest.current) setLoading(false);
    }
  };

  const closeMenu = () => {
    if (menu.current) menu.current.open = false;
  };
  const beginDocument = (title = "", text = "") => {
    if (!library || blocked) return;
    ++detailRequest.current;
    setLoading(false);
    setDocument(null);
    setFolderDraft(null);
    setDraft({ id: crypto.randomUUID(), title, text, folderId, entries: [], expectedRevision: library.revision });
    setError("");
    setNotice("");
    setChanged(false);
    closeMenu();
  };
  const beginFolder = () => {
    if (!library || blocked) return;
    setFolderDraft({ id: crypto.randomUUID(), name: "", expectedRevision: library.revision, operation: "create-folder" });
    setError("");
    setNotice("");
    closeMenu();
  };
  const importFile = async (file: File) => {
    const request = ++detailRequest.current;
    setLoading(true);
    setError("");
    try {
      const content = await readMemoryFile(file);
      if (live.current && request === detailRequest.current) beginDocument(content.title, content.text);
    } catch (cause) {
      if (live.current && request === detailRequest.current) setError(cause instanceof Error ? cause.message : "文件读取失败");
    } finally {
      if (live.current) setLoading(false);
    }
  };
  const change = async (action: MemoryLibraryAction): Promise<boolean> => {
    if (mutation.current || blocked || uncertain) return false;
    mutation.current = true;
    setSaving(true);
    setError("");
    setNotice("");
    ++listRequest.current;
    try {
      const result = await window.runloom.changeMemoryLibrary(action);
      if (!live.current) return false;
      if (!result.ok) {
        setError(result.error.message);
        setUncertain(["MEMORY_COMMIT_UNCERTAIN", "WRITE_FAILED"].includes(result.error.code));
        if (result.error.code === "MEMORY_REVISION_CONFLICT") setChanged(true);
        return false;
      }
      setLibrary(result.value);
      setChanged(false);
      setNotice("已保存");
      return true;
    } catch {
      if (live.current) {
        setError("保存结果未确认，请先核对保存结果");
        setUncertain(true);
      }
      return false;
    } finally {
      mutation.current = false;
      if (live.current) setSaving(false);
    }
  };

  const verify = async () => {
    setError("");
    const view = await load();
    if (!view || !live.current) return;
    if (draft) {
      if (view.documents.some((doc) => doc.id === draft.id)) {
        const result = await window.runloom.readMemoryDocument(draft.id).catch(() => null);
        if (!live.current) return;
        if (!result?.ok) {
          setError("正文仍未核实，请稍后重新核对");
          return;
        }
        setDocument(result.value);
        if (result.value.text === draft.text && result.value.title === draft.title.trim() && result.value.folderId === draft.folderId) {
          setDraft(null);
          setNotice("已核对，文档已保存");
        } else {
          setError("已读取已存正文；草稿仍保留。请对照下方正文后，选择使用已存版本或继续编辑草稿。");
          setDraft({ ...draft, expectedRevision: result.value.libraryRevision, entries: result.value.entries });
        }
      } else {
        setDraft({ ...draft, expectedRevision: view.revision });
        setNotice("已核对，文档尚未保存，草稿仍保留");
      }
    } else if (folderDraft) {
      const saved = view.folders.find((folder) => folder.id === folderDraft.id);
      if (saved?.name === folderDraft.name.trim()) {
        setFolderDraft(null);
        setNotice("已核对，文件夹已保存");
      } else {
        setFolderDraft({ ...folderDraft, expectedRevision: view.revision });
        setNotice("已重新读取文件夹，输入仍保留");
      }
    } else if (document) {
      await open(document.id);
    }
    setUncertain(false);
    setChanged(false);
  };

  const back = () => {
    if (saving || uncertain) return;
    ++detailRequest.current;
    setLoading(false);
    setError("");
    setNotice("");
    setChanged(false);
    if (draft || document) {
      setDraft(null);
      setDocument(null);
    } else if (folderDraft) {
      setFolderDraft(null);
    } else {
      setLocation({ kind: "home" });
    }
  };

  if (!enabled) return <p>记忆未启用，请在设置中开启。</p>;
  const items = library?.documents.filter((item) => item.folderId === folderId && (item.active || item.missing)) ?? [];
  return <div className="memory-library">
    <PageHeader
      title={draft ? document ? "编辑文档" : "新建文档" : document ? document.title : folderDraft ? folderDraft.operation === "create-folder" ? "新建文件夹" : "重命名文件夹" : location.kind === "home" ? "记忆" : folderName}
      {...(location.kind !== "home" || draft || document || folderDraft ? { back: { label: "返回文件夹", onBack: back, disabled: saving || uncertain } } : {})}
      actions={!draft && !document && !folderDraft ? <details className="memory-library-menu" ref={menu}>
        <summary aria-label="记忆操作"><MoreHorizontal size={21} /></summary>
        <div role="group" aria-label="记忆操作">
          <button disabled={blocked || !library} onClick={() => {
            closeMenu();
            picker.current?.click();
          }}><Upload size={16} />导入文件</button>
          <button disabled={blocked || !library} onClick={() => beginDocument()}><FileText size={16} />新建文档</button>
          <button disabled={blocked || !library} onClick={beginFolder}><Plus size={16} />新建文件夹</button>
          {folderId && library ? <button disabled={blocked} onClick={() => {
            setFolderDraft({ operation: "rename-folder", id: folderId, name: folderName, expectedRevision: library.revision });
            closeMenu();
          }}>重命名文件夹</button> : null}
        </div>
      </details> : document && !draft ? <><button className="ghost" aria-label="重新读取文档" disabled={saving || loading || !enabled} onClick={() => void open(document.id)}><RotateCw size={16} /></button><button className="ghost" disabled={blocked || document.missing || changed} onClick={() => setDraft({ id: document.id, title: document.title, text: document.text, folderId: document.folderId, entries: document.entries, expectedRevision: document.libraryRevision })}>编辑</button></> : null}
    />
    <input ref={picker} type="file" accept=".txt,.md,text/plain,text/markdown" hidden onChange={(e) => {
      const file = e.currentTarget.files?.[0];
      e.currentTarget.value = "";
      if (file) void importFile(file);
    }} />
    {error ? <p role="alert" className="memory-library-error">{error}</p> : null}
    {notice ? <p role="status" className="memory-library-notice">{notice}</p> : null}
    {changed || uncertain ? <div className="memory-library-refresh"><span>{uncertain ? "先核对保存结果，再进行下一步。" : "记忆已变化，草稿仍保留。"}</span><button disabled={saving} onClick={() => void verify()}>{uncertain ? "核对保存结果" : "读取最新版本"}</button></div> : null}
    {loading ? <p role="status">正在读取文档…</p> : null}
    {folderDraft ? <form className="memory-document-editor" onSubmit={(e) => {
      e.preventDefault();
      void (async () => {
        const current = folderDraft;
        if (!await change(current)) return;
        setFolderDraft(null);
        setLocation({ kind: "folder", id: current.id });
      })();
    }}>
      <label>文件夹名称<input autoFocus maxLength={80} value={folderDraft.name} disabled={saving || uncertain} onChange={(e) => setFolderDraft({ ...folderDraft, name: e.target.value })} /></label>
      <div className="actions"><button type="submit" disabled={blocked || uncertain || changed || !folderDraft.name.trim()}>{saving ? "保存中…" : "保存文件夹"}</button><button type="button" className="ghost" disabled={saving || uncertain} onClick={back}>取消</button></div>
    </form> : draft ? <form className="memory-document-editor" onSubmit={(e) => {
      e.preventDefault();
      void (async () => {
        if (!draft.title.trim() || !draft.text.trim()) return;
        const current = draft;
        if (!await change({ operation: "save-document", ...current })) return;
        setDraft(null);
        await open(current.id);
        setNotice("已保存");
      })();
    }}>
      <label>文档标题<input autoFocus maxLength={160} value={draft.title} disabled={saving || uncertain} onChange={(e) => setDraft({ ...draft, title: e.target.value })} /></label>
      <label>所在文件夹<select value={draft.folderId ?? ""} disabled={saving || uncertain} onChange={(e) => setDraft({ ...draft, folderId: e.target.value || null })}><option value="">未归档</option>{library?.folders.map((folder) => <option key={folder.id} value={folder.id}>{folder.name}</option>)}</select></label>
      <label>正文<textarea rows={16} value={draft.text} disabled={saving || uncertain} onChange={(e) => setDraft({ ...draft, text: e.target.value })} /></label>
      <small>支持 TXT / MD，每篇最多 64 KiB。保存后可供助手按相关内容引用。</small>
      <div className="actions"><button type="submit" disabled={blocked || uncertain || changed || !draft.title.trim() || !draft.text.trim()}>{saving ? "保存中…" : "保存文档"}</button><button type="button" className="ghost" disabled={saving || uncertain} onClick={back}>取消编辑</button></div>
      <details><summary>预览正文</summary><MessageContent text={draft.text} /></details>
    </form> : document ? <article className="memory-document-body">{document.uncertain ? <small>不确定</small> : null}<MessageContent text={document.text || "正文暂不可用。"} /></article> : !folderDraft && !loading ? library ? location.kind === "home" ? <MemoryFolders library={library} onOpen={(id) => {
      closeMenu();
      setLocation({ kind: "folder", id });
      setError("");
      setNotice("");
    }} /> : <div className="memory-library-grid memory-document-grid">
      {items.length === 0 ? <div className="memory-library-empty"><FolderOpen size={32} /><p>还没有文档</p><button className="ghost" disabled={blocked} onClick={() => picker.current?.click()}>导入文件</button><button className="ghost" disabled={blocked} onClick={() => beginDocument()}>新建文档</button></div> : items.map((item) => <button type="button" className="memory-document-tile" key={item.id} onClick={() => void open(item.id)}><FileText size={26} /><strong>{item.title}</strong>{item.uncertain ? <small>不确定</small> : null}{item.updatedAt ? <small>更新于 {new Date(item.updatedAt).toLocaleDateString("zh-CN")}</small> : null}<p>{item.preview}</p>{item.missing ? <small>部分内容已删除</small> : null}</button>)}
    </div> : <p>{error ? <button className="ghost" onClick={() => void load()}>重新加载</button> : "正在读取记忆…"}</p> : null}
    {draft && document ? <details className="memory-document-compare"><summary>已保存的正文</summary><h2>{document.title}</h2><MessageContent text={document.text} /><button disabled={saving || uncertain} onClick={() => setDraft(null)}>使用已存版本</button></details> : null}
    {document && !draft && onManage ? <details className="memory-document-details"><summary>来源</summary><p>当前工作区可用{!document.active ? " · 当前未引用" : ""}</p><button className="ghost" onClick={onManage}>编辑或删除</button></details> : null}
  </div>;
}

export type MemoryViewTab = "library" | "formal";

export interface MemoryPanelTabState {
  tab: MemoryViewTab;
  visitedLibrary: boolean;
  visitedFormal: boolean;
}

export function selectMemoryTab(state: MemoryPanelTabState, next: MemoryViewTab): MemoryPanelTabState {
  return {
    tab: next,
    visitedLibrary: state.visitedLibrary || next === "library",
    visitedFormal: state.visitedFormal || next === "formal",
  };
}

export function MemoryPanel(props: {
  libraryAvailable?: boolean; onManage?: () => void; managementOnly?: boolean;
  initialTab?: MemoryViewTab | undefined; initialMaintenance?: MemoryMaintenance | null | undefined;
  info?: AppInfo | null; busy?: boolean;
  memory: { enabled: boolean; autoConsolidate: boolean }; threadId?: string; temporaryThread: boolean;
  controllerIdle: boolean; refreshToken: number;
}) {
  const initialTab = props.initialTab ?? "library";
  const [tabState, setTabState] = useState<MemoryPanelTabState>({
    tab: initialTab,
    visitedLibrary: initialTab === "library",
    visitedFormal: initialTab === "formal",
  });
  const { tab, visitedLibrary, visitedFormal } = tabState;
  const idPrefix = useId();
  const libraryTabId = `${idPrefix}-library-tab`;
  const formalTabId = `${idPrefix}-formal-tab`;
  const libraryPanelId = `${idPrefix}-library-panel`;
  const formalPanelId = `${idPrefix}-formal-panel`;
  const showSwitcher = !props.managementOnly && props.libraryAvailable === true;
  const switchTab = (next: MemoryViewTab) => setTabState((current) => selectMemoryTab(current, next));
  const handleManage = props.onManage ?? (() => switchTab("formal"));
  return <div className="personal-memory">
    {props.info && memorySetupNeeded(props.info) ? <MemorySetup info={props.info} busy={props.busy ?? !props.controllerIdle} /> : null}
    <MemoryExtractionFailureHistory enabled={props.memory.enabled} refreshToken={props.refreshToken} busy={!props.controllerIdle} initialMaintenance={props.initialMaintenance} />
    {showSwitcher ? <div className="memory-segments" role="tablist" aria-label="记忆视图">
      <button id={libraryTabId} type="button" role="tab" aria-selected={tab === "library"} aria-controls={libraryPanelId} onClick={() => switchTab("library")}>文档库</button>
      <button id={formalTabId} type="button" role="tab" aria-selected={tab === "formal"} aria-controls={formalPanelId} onClick={() => switchTab("formal")}>正式记忆</button>
    </div> : null}
    {props.managementOnly ? <FormalMemories enabled={props.memory.enabled} controllerIdle={props.controllerIdle} refreshToken={props.refreshToken} />
      : props.libraryAvailable
        ? <>
          {visitedLibrary ? <div id={libraryPanelId} role="tabpanel" aria-labelledby={libraryTabId} hidden={tab !== "library"}>
            <MemoryLibraryPanel enabled={props.memory.enabled} controllerIdle={props.controllerIdle} refreshToken={props.refreshToken} onManage={handleManage} />
          </div> : null}
          {visitedFormal ? <div id={formalPanelId} role="tabpanel" aria-labelledby={formalTabId} hidden={tab !== "formal"}>
            <FormalMemories enabled={props.memory.enabled} controllerIdle={props.controllerIdle} refreshToken={props.refreshToken} />
          </div> : null}
        </>
        : <p role="status">需要更新 Serika 后才能使用记忆文件夹。</p>}
  </div>;
}
