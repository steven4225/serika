import React, { useEffect, useRef, useState } from "react";
import type { AppInfo, ThreadSummary } from "../../../shared/ui-contract.js";
import { formatRecordTime } from "../../../shared/execution-records.js";
import { Icon } from "../icons.js";
import { threadTitle, visibleThreads } from "../thread-list-data.js";

/** Filters visible threads for the header quick switcher without touching disk state. */
export function filterQuickThreads(input: {
  threads: readonly ThreadSummary[];
  currentThreadId: string;
  drafts: ReadonlyMap<string, string>;
  query: string;
}): ThreadSummary[] {
  const base = visibleThreads(input.threads, input.currentThreadId, input.drafts, false);
  const needle = input.query.trim().toLocaleLowerCase();
  if (!needle) return base;
  return base.filter(thread => {
    const draft = input.drafts.get(thread.threadId) ?? "";
    const title = threadTitle(thread, draft);
    return title.toLocaleLowerCase().includes(needle)
      || (thread.preview ?? "").toLocaleLowerCase().includes(needle)
      || draft.toLocaleLowerCase().includes(needle);
  });
}

/** Header title control that opens a lightweight recent-conversations switcher. */
export function ConversationSwitcher({
  title,
  currentThreadId,
  threads,
  drafts,
  busy,
  onSelect,
  onNew,
  onOpenAll,
}: {
  title: string;
  currentThreadId: string | undefined;
  threads: readonly ThreadSummary[];
  drafts: ReadonlyMap<string, string>;
  busy: boolean;
  onSelect: (threadId: string) => void;
  onNew: () => void;
  onOpenAll: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const root = useRef<HTMLDivElement | null>(null);
  const searchInput = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    requestAnimationFrame(() => searchInput.current?.focus());
    const onPointerDown = (event: MouseEvent) => {
      if (root.current && !root.current.contains(event.target as Node)) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        setOpen(false);
      }
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const items = currentThreadId
    ? filterQuickThreads({ threads, currentThreadId, drafts, query })
    : [];

  return (
    <div className="personal-thread-switcher" ref={root}>
      <button
        type="button"
        className="personal-conversation-title personal-thread-trigger"
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-label={`切换对话：${title}`}
        title={title}
        onClick={() => { setOpen(value => !value); setQuery(""); }}
      >
        <span>{title}</span>
        <Icon name="chevron" size={13} style={{ transform: open ? "rotate(-90deg)" : "rotate(90deg)" }} />
      </button>
      {open ? (
        <div className="personal-thread-popover" role="dialog" aria-label="切换对话">
          <div className="personal-thread-popover-head">
            <input
              ref={searchInput}
              type="search"
              value={query}
              placeholder="筛选对话标题或草稿…"
              aria-label="筛选最近对话"
              onChange={event => setQuery(event.target.value)}
            />
            {busy ? <p className="personal-thread-popover-hint" role="status">当前处理结束后可切换对话</p> : null}
          </div>
          <div className="personal-thread-popover-list">
            {items.length === 0 ? (
              <p className="personal-thread-popover-empty">{query.trim() ? "没有匹配的近期对话" : "暂无其他对话"}</p>
            ) : items.map(thread => {
              const current = thread.threadId === currentThreadId;
              const draft = drafts.get(thread.threadId);
              const when = thread.activityAt ?? thread.savedAt;
              return (
                <button
                  type="button"
                  key={thread.threadId}
                  className={`personal-thread-option${current ? " current" : ""}`}
                  disabled={(busy && !current) || !!thread.error}
                  onClick={() => { setOpen(false); if (!current) onSelect(thread.threadId); }}
                >
                  <span className="personal-thread-option-head">
                    <strong>{threadTitle(thread, draft)}</strong>
                    {when ? <small>{formatRecordTime(when)}</small> : null}
                  </span>
                  <span className="personal-thread-option-meta">
                    {current ? <span className="personal-thread-badge current">当前</span> : null}
                    {draft ? <span className="personal-thread-badge draft">草稿</span> : null}
                    {thread.error ? <span className="personal-thread-badge warn">不可读</span> : null}
                    <span className="personal-thread-option-preview">{thread.error ? "查看全部对话以核对详情" : draft ?? thread.preview ?? "尚未发送消息"}</span>
                  </span>
                </button>
              );
            })}
          </div>
          <div className="personal-thread-popover-foot">
            <button type="button" className="ghost" disabled={busy} onClick={() => { setOpen(false); onNew(); }}>
              <Icon name="new-chat" size={14} />新对话
            </button>
            <button type="button" className="ghost" onClick={() => { setOpen(false); onOpenAll(); }}>
              全部对话与详情
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

/** Compact strip surfacing active project and autonomy mode right under the chat header. */
export function WorkspaceContextStrip({
  info,
  onOpenProject,
  onOpenAutonomy,
}: {
  info: AppInfo | null;
  onOpenProject: () => void;
  onOpenAutonomy: () => void;
}) {
  if (!info) return null;
  const projectLabel = info.project ? info.project.name : "无项目";
  const projectTitle = info.project ? `当前项目：${info.project.directory}（点击切换）` : "当前未选择项目（点击配置）";
  const autonomyEnabled = info.autonomy?.enabled === true;
  return (
    <div className="personal-context-strip" aria-label="当前工作区与授权状态">
      <button type="button" className="personal-context-chip" title={projectTitle} onClick={onOpenProject}>
        <span>项目 · {projectLabel}</span>
      </button>
      {info.autonomy ? (
        <button
          type="button"
          className={`personal-context-chip${autonomyEnabled ? " is-active" : ""}`}
          title={autonomyEnabled ? "已开启本机自主执行（Seatbelt 沙箱），点击管理" : "当前为逐次确认模式，点击管理"}
          onClick={onOpenAutonomy}
        >
          <Icon name="shield" size={12} />
          <span>{autonomyEnabled ? "自主沙箱" : "逐次确认"}</span>
        </button>
      ) : null}
    </div>
  );
}
