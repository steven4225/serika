import type { AutomationOverview, AutomationResult, TaskListV3 } from "@serika/assistant";
import { isSilentTaskCompletion } from "@serika/assistant/browser";
import { ChevronLeft, ChevronRight, Search, SlidersHorizontal, X } from "lucide-react";
import React, { useEffect, useId, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { formatRecordTime } from "../../../shared/execution-records.js";
import { createTaskNoticeDismissals, humanFacingTitle, type AppInfo, type RssWorkerResponse, type ThreadSummary } from "../../../shared/ui-contract.js";
import { workTaskPhase, type WorkTask, type WorkTaskPhase } from "../../../shared/work-tasks.js";
import { Icon } from "../icons.js";
import { localWhen, reminderClock, scheduleStatusLabel } from "../reminder-copy.js";
import { selectCurrentTask, taskStatusLabels } from "../work-tasks.js";
import { threadTitle, visibleThreads } from "./tasks-page.js";

export function EntryCardContent({ title, description }: { title: string; description: string }) {
  return <>
    <span className="entry-card-copy"><strong>{title}</strong><span>{description}</span></span>
    <span className="entry-card-arrow" aria-hidden="true"><ChevronRight size={18} /></span>
  </>;
}

export interface PageBack {
  label: string;
  onBack: () => void;
  disabled?: boolean;
}

export function PageHeader({ title, description, back, actions }: {
  title: string; description?: ReactNode;
  back?: PageBack; actions?: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    heading.current?.focus();
  }, []);
  return <header className="page-header">
    {back ? <button type="button" className="page-back" aria-label={back.label} title={back.label} disabled={back.disabled === true} onClick={back.onBack}>
      <ChevronLeft size={18} aria-hidden="true" />
    </button> : null}
    <div className="page-header-copy">
      <h1 ref={heading} tabIndex={-1}>{title}</h1>
      {description ? <p className="page-header-note">{description}</p> : null}
    </div>
    {actions ? <div className="page-header-actions">{actions}</div> : null}
  </header>;
}

export const PERSONAL_SPLIT_KEY = "serika:personal-chat-fraction";
export const PERSONAL_SIDEBAR_KEY = "serika:personal-sidebar";
export const PERSONAL_COMPACT_BREAKPOINT = 906;
const DEFAULT_CHAT_FRACTION = 0.5;
const MIN_CHAT_FRACTION = 0.3;
const MAX_CHAT_FRACTION = 0.7;

export function clampChatFraction(width: number, requested: number): number {
  if (!Number.isFinite(width) || width < PERSONAL_COMPACT_BREAKPOINT) return DEFAULT_CHAT_FRACTION;
  const availableWidth = width - 6;
  const minimum = Math.max(MIN_CHAT_FRACTION, 420 / availableWidth);
  const maximum = Math.min(MAX_CHAT_FRACTION, 1 - 480 / availableWidth);
  const fraction = Number.isFinite(requested) ? requested : DEFAULT_CHAT_FRACTION;
  return Math.max(minimum, Math.min(maximum, fraction));
}

export function loadChatFraction(raw: string | null): number {
  if (raw === null || raw.trim() === "") return DEFAULT_CHAT_FRACTION;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? Math.max(MIN_CHAT_FRACTION, Math.min(MAX_CHAT_FRACTION, parsed)) : DEFAULT_CHAT_FRACTION;
}

export const loadSidebarOpen = (raw: string | null): boolean => raw !== "collapsed";

export {
  backFrom, backLabel, dashboardTabForDetail, pageTitle, pagesAfterOpen,
  type DetailTab, type PersonalPage, type PersonalPill,
} from "../navigation.js";

export function useSplitLayout(mobileDashboard: boolean) {
  const [windowWidth, setWindowWidth] = useState(window.innerWidth);
  const [chatFraction, setChatFraction] = useState(() => loadChatFraction(localStorage.getItem(PERSONAL_SPLIT_KEY)));
  const [sidebarOpen, setSidebarOpen] = useState(() => loadSidebarOpen(localStorage.getItem(PERSONAL_SIDEBAR_KEY)));
  const splitRoot = useRef<HTMLDivElement | null>(null);
  const compact = windowWidth < PERSONAL_COMPACT_BREAKPOINT;
  const dashboardOpen = compact ? mobileDashboard : sidebarOpen;
  const actualFraction = clampChatFraction(windowWidth, chatFraction);
  useEffect(() => {
    const resize = () => setWindowWidth(window.innerWidth);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);
  const saveSplit = (value: number) => {
    const next = clampChatFraction(windowWidth, value);
    setChatFraction(next);
    try {
      localStorage.setItem(PERSONAL_SPLIT_KEY, String(next));
    } catch { /* Preference storage is optional. */ }
  };
  const rememberSidebar = (open: boolean) => {
    setSidebarOpen(open);
    try {
      localStorage.setItem(PERSONAL_SIDEBAR_KEY, open ? "open" : "collapsed");
    } catch { /* Preference storage is optional. */ }
  };
  return { windowWidth, sidebarOpen, splitRoot, compact, dashboardOpen, actualFraction, saveSplit, rememberSidebar };
}

export function filterQuickThreads(input: {
  threads: readonly ThreadSummary[]; currentThreadId: string; drafts: ReadonlyMap<string, string>; query: string;
}): ThreadSummary[] {
  const base = visibleThreads(input.threads, input.currentThreadId, input.drafts, false);
  const needle = input.query.trim().toLocaleLowerCase();
  if (!needle) return base;
  return base.filter((thread) => {
    const draft = input.drafts.get(thread.threadId) ?? "";
    return threadTitle(thread, draft).toLocaleLowerCase().includes(needle)
      || (thread.preview ?? "").toLocaleLowerCase().includes(needle)
      || draft.toLocaleLowerCase().includes(needle);
  });
}

export function ConversationSwitcher({ title, currentThreadId, threads, drafts, busy, onSelect, onNew, onOpenAll }: {
  title: string; currentThreadId: string | undefined; threads: readonly ThreadSummary[];
  drafts: ReadonlyMap<string, string>; busy: boolean; onSelect: (threadId: string) => void; onNew: () => void; onOpenAll: () => void;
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
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      setOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  const items = currentThreadId ? filterQuickThreads({ threads, currentThreadId, drafts, query }) : [];
  return <div className="personal-thread-switcher" ref={root}>
    <button
      type="button"
      className="personal-conversation-title personal-thread-trigger"
      aria-expanded={open}
      aria-haspopup="dialog"
      aria-label={`切换对话：${title}`}
      title={title}
      onClick={() => {
        setOpen((value) => !value);
        setQuery("");
      }}
    >
      <span>{title}</span>
      <Icon name="chevron" size={13} style={{ transform: open ? "rotate(-90deg)" : "rotate(90deg)" }} />
    </button>
    {open ? <div className="personal-thread-popover" role="dialog" aria-label="切换对话">
      <div className="personal-thread-popover-head">
        <input ref={searchInput} type="search" value={query} placeholder="筛选对话标题或草稿…" aria-label="筛选最近对话" onChange={(e) => setQuery(e.target.value)} />
        {busy ? <p className="personal-thread-popover-hint" role="status">当前处理结束后可切换对话</p> : null}
      </div>
      <div className="personal-thread-popover-list">
        {items.length === 0 ? <p className="personal-thread-popover-empty">{query.trim() ? "没有匹配的近期对话" : "暂无其他对话"}</p> : items.map((thread) => {
          const current = thread.threadId === currentThreadId;
          const draft = drafts.get(thread.threadId);
          const when = thread.activityAt ?? thread.savedAt;
          return <button type="button" key={thread.threadId} className={`personal-thread-option${current ? " current" : ""}`} disabled={(busy && !current) || !!thread.error} onClick={() => {
            setOpen(false);
            if (!current) onSelect(thread.threadId);
          }}>
            <span className="personal-thread-option-head"><strong>{threadTitle(thread, draft)}</strong>{when ? <small>{formatRecordTime(when)}</small> : null}</span>
            <span className="personal-thread-option-meta">
              {current ? <span className="personal-thread-badge current">当前</span> : null}
              {draft ? <span className="personal-thread-badge draft">草稿</span> : null}
              {thread.error ? <span className="personal-thread-badge warn">不可读</span> : null}
              <span className="personal-thread-option-preview">{thread.error ? "查看全部对话以核对详情" : draft ?? thread.preview ?? "尚未发送消息"}</span>
            </span>
          </button>;
        })}
      </div>
      <div className="personal-thread-popover-foot">
        <button type="button" className="ghost" disabled={busy} onClick={() => {
          setOpen(false);
          onNew();
        }}><Icon name="new-chat" size={14} />新对话</button>
        <button type="button" className="ghost" onClick={() => {
          setOpen(false);
          onOpenAll();
        }}>全部对话</button>
      </div>
    </div> : null}
  </div>;
}

export function WorkspaceContextStrip({ info, onOpenProject, onOpenAutonomy }: { info: AppInfo | null; onOpenProject: () => void; onOpenAutonomy: () => void }) {
  if (!info) return null;
  const projectLabel = info.project ? info.project.name : "无项目";
  const projectTitle = info.project ? `当前项目：${info.project.directory}（点击切换）` : "当前未选择项目（点击配置）";
  const autonomyEnabled = info.autonomy?.enabled === true;
  return <div className="personal-context-strip" aria-label="当前工作区与授权状态">
    <button type="button" className="personal-context-chip" title={projectTitle} onClick={onOpenProject}><span>项目 · {projectLabel}</span></button>
    {info.autonomy ? <button type="button" className={`personal-context-chip${autonomyEnabled ? " is-active" : ""}`} title={autonomyEnabled ? "已开启本机自主执行（Seatbelt 沙箱），点击管理" : "当前为逐次确认模式，点击管理"} onClick={onOpenAutonomy}>
      <Icon name="shield" size={12} />
      <span>{autonomyEnabled ? "自主沙箱" : "逐次确认"}</span>
    </button> : null}
  </div>;
}

export const SEARCH_FILTERS = ["message", "file", "link", "image", "all"] as const;
export type SearchFilter = (typeof SEARCH_FILTERS)[number];
type DeferredSearchFilter = "file" | "link" | "image";
export const SEARCH_FILTER_LABEL: Record<SearchFilter, string> = { message: "消息", file: "文件", link: "链接", image: "图片", all: "全部" };
export const SEARCH_KEYBOARD_HINT = "按 Tab 切换筛选，按 ↑↓ 导航，按 ↩ 选择，按 ESC 关闭";
export const SEARCH_NO_MATCH = "没有匹配的消息。";
export const SEARCH_PARTIAL_FAILURE = "部分对话暂时无法搜索";
export const SEARCH_HISTORY_UNAVAILABLE = "暂时搜不到历史，请稍后重试";

export const isDeferredSearchFilter = (filter: SearchFilter): filter is DeferredSearchFilter => filter === "file" || filter === "link" || filter === "image";
export const nextSearchFilter = (current: SearchFilter, direction: 1 | -1): SearchFilter => SEARCH_FILTERS[(SEARCH_FILTERS.indexOf(current) + direction + SEARCH_FILTERS.length) % SEARCH_FILTERS.length] ?? "message";
export const deferredSearchHint = (filter: DeferredSearchFilter): string => `${SEARCH_FILTER_LABEL[filter]}还不能在这里搜索，这次不会报错。可以改搜消息。`;

export interface MessageSearchHit { threadId: string; messageId?: string | undefined; title: string; preview: string }
export interface MessageSearchInspection { hits: MessageSearchHit[]; failedThreads: number; readableThreads: number }
export type MessageSearchNotice = "none" | "partial" | "unavailable";

export function inspectMessageSearch(threads: readonly ThreadSummary[], query: string, drafts: ReadonlyMap<string, string>): MessageSearchInspection {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return { hits: [], failedThreads: 0, readableThreads: 0 };
  const hits: MessageSearchHit[] = [];
  let failedThreads = 0;
  let readableThreads = 0;
  for (const thread of threads) {
    if (typeof thread.error === "string" && thread.error.trim() !== "") failedThreads += 1;
    else readableThreads += 1;
    const draft = drafts.get(thread.threadId);
    if (thread.matchesQuery !== true && !(draft && draft.toLocaleLowerCase().includes(needle))) continue;
    hits.push({
      threadId: thread.threadId,
      ...(thread.matchesQuery === true && typeof thread.matchedMessageId === "string" && thread.matchedMessageId.length > 0
        ? { messageId: thread.matchedMessageId }
        : {}),
      title: threadTitle(thread, draft),
      preview: humanFacingTitle((thread.preview ?? draft ?? "").replace(/\s+/g, " ").trim(), "打开这段对话"),
    });
  }
  return { hits, failedThreads, readableThreads };
}

export function messageSearchNotice(inspection: Pick<MessageSearchInspection, "hits" | "failedThreads" | "readableThreads">): MessageSearchNotice {
  if (inspection.failedThreads === 0) return "none";
  return inspection.hits.length === 0 && inspection.readableThreads === 0 ? "unavailable" : "partial";
}

export function searchKeyAction(input: { key: string; shiftKey: boolean; filter: SearchFilter; index: number; count: number }) {
  switch (input.key) {
    case "Escape": return { type: "close" as const };
    case "Tab": return { type: "cycle" as const, filter: nextSearchFilter(input.filter, input.shiftKey ? -1 : 1) };
    case "ArrowDown":
    case "ArrowUp": {
      if (input.count === 0) return { type: "move" as const, index: -1 };
      const step = input.key === "ArrowDown" ? 1 : -1;
      return { type: "move" as const, index: input.index < 0 ? (step === 1 ? 0 : input.count - 1) : (input.index + step + input.count) % input.count };
    }
    case "Enter": return input.count === 0 ? { type: "ignore" as const } : { type: "select" as const, index: input.index < 0 ? 0 : input.index };
    default: return { type: "ignore" as const };
  }
}

const EMPTY_INSPECTION: MessageSearchInspection = { hits: [], failedThreads: 0, readableThreads: 0 };

function SearchHint({ text, status = false }: { text: string; status?: boolean }) {
  const pivot = text.indexOf("，按 ↩");
  return <p role={status ? "status" : undefined}>{pivot === -1 ? text : <>{text.slice(0, pivot + 1)}<br />{text.slice(pivot + 1)}</>}</p>;
}

export function SearchResults({ hits, notice, index, filter, busy = false, currentThreadId, listRef, onHover, onOpen }: {
  hits: readonly MessageSearchHit[]; notice: MessageSearchNotice; index: number; filter: SearchFilter;
  busy?: boolean; currentThreadId?: string | undefined; listRef?: React.Ref<HTMLDivElement>;
  onHover?: (hitIndex: number) => void; onOpen?: (threadId: string, messageId?: string) => void;
}) {
  if (hits.length === 0) {
    return <div className="personal-search-empty">
      <Search size={72} strokeWidth={1.25} aria-hidden="true" />
      <SearchHint text={notice === "unavailable" ? SEARCH_HISTORY_UNAVAILABLE : SEARCH_NO_MATCH} status={true} />
      {notice === "partial" ? <p className="personal-search-status" role="status">{SEARCH_PARTIAL_FAILURE}</p> : null}
      <SearchHint text={SEARCH_KEYBOARD_HINT} />
    </div>;
  }
  return <>
    {notice === "partial" ? <p className="personal-search-status" role="status">{SEARCH_PARTIAL_FAILURE}</p> : null}
    <div role="listbox" aria-label="搜索结果" ref={listRef}>
      <p className="personal-search-group">消息</p>
      {hits.map((hit, hitIndex) => {
        const locked = busy && hit.threadId !== currentThreadId;
        return <button type="button" role="option" className="personal-search-hit" key={`${hit.title}:${hit.preview}:${hitIndex}`} aria-selected={hitIndex === index} disabled={locked} onMouseEnter={() => onHover?.(hitIndex)} onClick={() => {
          if (!locked) onOpen?.(hit.threadId, hit.messageId);
        }}>
          <strong>{hit.title}</strong>
          <small>{hit.preview}</small>
        </button>;
      })}
      {filter === "all" ? <p className="personal-search-note">文件、链接和图片还不能在这里搜索，这次不会报错。</p> : null}
    </div>
  </>;
}

export function SearchOverlay({ drafts, busy = false, currentThreadId, onClose, onOpenThread }: {
  drafts: ReadonlyMap<string, string>; busy?: boolean; currentThreadId?: string | undefined;
  onClose: () => void; onOpenThread: (threadId: string, messageId?: string) => void;
}) {
  const titleId = useId();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<SearchFilter>("message");
  const [inspection, setInspection] = useState<MessageSearchInspection>(EMPTY_INSPECTION);
  const [index, setIndex] = useState(-1);
  const [status, setStatus] = useState<"idle" | "loading" | "ready" | "failed">("idle");
  const resultsRef = useRef<HTMLDivElement>(null);
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const draftStamp = [...drafts].map(([id, text]) => `${id}\u0000${text}`).join("\u0001");

  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.isComposing || event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);

  useEffect(() => {
    if (isDeferredSearchFilter(filter) || query.trim() === "") {
      setInspection(EMPTY_INSPECTION);
      setIndex(-1);
      setStatus("idle");
      return;
    }
    let active = true;
    setInspection(EMPTY_INSPECTION);
    setIndex(-1);
    setStatus("loading");
    const timer = window.setTimeout(() => {
      void window.runloom.listThreads(query.trim()).then((threads) => {
        if (!active) return;
        const next = inspectMessageSearch(threads, query, draftsRef.current);
        setInspection(next);
        setIndex(next.hits.length > 0 ? 0 : -1);
        setStatus("ready");
      }).catch(() => {
        if (!active) return;
        setInspection(EMPTY_INSPECTION);
        setIndex(-1);
        setStatus("failed");
      });
    }, 160);
    return () => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [query, filter, draftStamp]);

  useEffect(() => {
    if (index >= 0) resultsRef.current?.querySelectorAll<HTMLElement>('[role="option"]').item(index)?.scrollIntoView({ block: "nearest" });
  }, [index, inspection]);

  const hits = inspection.hits;
  const notice = status === "ready" ? messageSearchNotice(inspection) : "none";
  const deferred = isDeferredSearchFilter(filter) ? deferredSearchHint(filter) : null;
  const showHits = !deferred && hits.length > 0;
  const emptyHint = deferred ?? (query.trim() === "" ? SEARCH_KEYBOARD_HINT : status === "failed" ? "消息搜索暂时失败，可以再试一次。" : status === "loading" ? "正在搜索…" : notice === "unavailable" ? SEARCH_HISTORY_UNAVAILABLE : SEARCH_NO_MATCH);

  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.nativeEvent.isComposing) return;
    const action = searchKeyAction({ key: event.key, shiftKey: event.shiftKey, filter, index, count: showHits ? hits.length : 0 });
    if (action.type === "ignore") return;
    event.preventDefault();
    if (action.type === "close") {
      event.stopPropagation();
      onClose();
    } else if (action.type === "cycle") {
      setFilter(action.filter);
      setIndex(-1);
    } else if (action.type === "move") {
      setIndex(action.index);
    } else {
      const hit = hits[action.index];
      if (hit && (!busy || hit.threadId === currentThreadId)) onOpenThread(hit.threadId, hit.messageId);
    }
  };

  return <div className="personal-search-layer" onMouseDown={onClose}>
    <div className="personal-search-dialog" role="dialog" aria-modal="true" aria-labelledby={titleId} onMouseDown={(e) => e.stopPropagation()} onKeyDown={onKeyDown}>
      <div className="personal-search-input-row">
        <Search size={22} aria-hidden="true" />
        <input id={titleId} type="search" autoFocus autoComplete="off" maxLength={200} placeholder="搜索" aria-label="搜索" value={query} onChange={(e) => setQuery(e.target.value)} />
        <button type="button" className="personal-search-close" aria-label="关闭搜索" title="关闭（Esc）" onClick={onClose}><X size={18} aria-hidden="true" /></button>
      </div>
      <div className="personal-search-filters" role="toolbar" aria-label="搜索筛选">
        {SEARCH_FILTERS.filter((item) => item !== "all").map((item) => <button type="button" key={item} aria-pressed={filter === item} onClick={() => {
          setFilter(item);
          setIndex(-1);
        }}>{SEARCH_FILTER_LABEL[item]}</button>)}
        <button type="button" className="personal-search-all" aria-pressed={filter === "all"} onClick={() => {
          setFilter("all");
          setIndex(-1);
        }}><SlidersHorizontal size={15} aria-hidden="true" />{SEARCH_FILTER_LABEL.all}</button>
      </div>
      <div className="personal-search-body">
        {showHits || (status === "ready" && !deferred && query.trim() !== "")
          ? <SearchResults hits={hits} notice={notice} index={index} filter={filter} busy={busy} currentThreadId={currentThreadId} listRef={resultsRef} onHover={setIndex} onOpen={onOpenThread} />
          : <div className="personal-search-empty">
              <Search size={72} strokeWidth={1.25} aria-hidden="true" />
              <SearchHint text={emptyHint} status={true} />
              {deferred || query.trim() !== "" ? <SearchHint text={SEARCH_KEYBOARD_HINT} /> : null}
            </div>}
      </div>
    </div>
  </div>;
}

const BRIEF_SUMMARY_LIMIT = 3;
const TIME_ZONE = "Asia/Shanghai";
const ACTIVE_PHASES = new Set<WorkTaskPhase>(["ready", "running", "paused"]);
const DIRECTION_PHASES = new Set<WorkTaskPhase>(["needs_review", "awaiting_acceptance"]);

type BriefPeriod = "morning" | "evening";
type BriefName = "晨间简报" | "晚间简报";
type FeedState = "hidden" | "loading" | "ready" | "failed";
export type InboxNotification = "pending" | "submitted" | "failed" | "omitted";

export interface BriefContinueTarget {
  kind: "task" | "thread"; threadId: string; taskId: string | null; compose: boolean; draft: string; openTask?: boolean;
}

export interface BriefAction { label: string; tone: "primary" | "secondary" | "direction"; target: BriefContinueTarget }

export type BriefBody =
  | { kind: "kpis"; lead: string | null; cells: { label: string; value: string; note: string }[]; notes: string[] }
  | { kind: "groups"; groups: { title: string; lines: string[] }[]; more: string | null }
  | { kind: "quote"; note: string | null; text: string }
  | { kind: "text"; text: string };

export interface BriefCard { key: string; eyebrow: string; title: string; at: string; body: BriefBody; risk: string | null; actions: BriefAction[]; taskId?: string }

export interface TodayBriefModel {
  mode: "connecting" | "reading" | "empty" | "stream"; message: string | null;
  next: { when: string; name: BriefName } | null;
  status: { eyebrow: string; title: string; body: string; risk: string | null; action: BriefAction | null } | null;
  sections: { key: string; dayKey: string; period: BriefPeriod; when: string; name: BriefName; cards: BriefCard[] }[];
  footer: string | null; emptyLead: string | null;
}

export interface TodayFeedReminder { eyebrow: string; subject: string; whenLabel: string; at: string | null; status: string }
export interface TodayFeedInbox { eyebrow: string; subject: string; at: string; status: string; attention: boolean; notification: InboxNotification | null }

export interface TodayBriefFeeds {
  reminders: readonly TodayFeedReminder[]; remindersState: FeedState;
  inbox: readonly TodayFeedInbox[]; inboxState: FeedState;
  worker: RssWorkerResponse | null; workerState: "hidden" | "checking" | "ready";
}

export const hiddenFeeds: TodayBriefFeeds = { reminders: [], remindersState: "hidden", inbox: [], inboxState: "hidden", worker: null, workerState: "hidden" };
export const checkingFeeds: TodayBriefFeeds = { reminders: [], remindersState: "loading", inbox: [], inboxState: "loading", worker: null, workerState: "checking" };

export function todayTaskSummary(info: AppInfo | null, tasks: readonly WorkTask[], loading: boolean, error: string | null) {
  if (!info) return { state: "connecting" as const, message: "正在连接工作区…" };
  if (!info.workTasks) return { state: "disabled" as const, message: "工作任务未启用，你仍然可以直接聊天。" };
  if (error) return { state: "failed" as const, message: error };
  if (loading) return { state: "loading" as const, message: "正在读取当前会话的任务…" };
  const current = selectCurrentTask(tasks.filter((task) => !["completed", "cancelled"].includes(task.status)));
  return {
    state: "ready" as const,
    ongoing: tasks.filter((task) => ACTIVE_PHASES.has(workTaskPhase(task))).length,
    awaiting: tasks.filter((task) => DIRECTION_PHASES.has(workTaskPhase(task))).length,
    completed: tasks.filter((task) => task.status === "completed").length,
    current,
    currentStatus: current ? taskStatusLabels[workTaskPhase(current)] : null,
  };
}

export const visibleBriefCards = (cards: readonly BriefCard[], expanded: boolean): readonly BriefCard[] =>
  expanded || cards.length <= BRIEF_SUMMARY_LIMIT ? cards : cards.slice(0, BRIEF_SUMMARY_LIMIT);

const INBOX_NOTIFICATION_NOTES: Record<InboxNotification, string> = {
  omitted: "当时窗口在前台，没有向系统提交通知。", submitted: "已提交系统通知，不代表你已经看到。",
  failed: "系统通知没有提交成功。", pending: "系统通知还在等待提交。",
};

export const inboxNotificationNote = (status: InboxNotification | null): string | null => status === null ? null : INBOX_NOTIFICATION_NOTES[status];

function shanghaiParts(date: Date): { hour: number; dayKey: string; stamp: string } {
  return {
    hour: Number(new Intl.DateTimeFormat("en-GB", { timeZone: TIME_ZONE, hour: "2-digit", hourCycle: "h23" }).format(date)),
    dayKey: new Intl.DateTimeFormat("en-CA", { timeZone: TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit" }).format(date),
    stamp: new Intl.DateTimeFormat("zh-CN", { timeZone: TIME_ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(date),
  };
}

export function nextBriefSlot(now: Date): { when: string; name: BriefName } {
  const hour = shanghaiParts(now).hour;
  return hour < 8 ? { when: "今天 8:00", name: "晨间简报" } : hour < 20 ? { when: "今天 20:00", name: "晚间简报" } : { when: "明天 8:00", name: "晨间简报" };
}

const periodOf = (hour: number): BriefPeriod => hour < 12 ? "morning" : "evening";

function humanError(value: string | null | undefined, fallback: string): string {
  const cleaned = humanFacingTitle(value, "").replace(/\b[A-Z][A-Z0-9]+(?:_[A-Z0-9]+)+\b/g, " ").replace(/\s+/g, " ").replace(/^[\s:：,，._\-#/]+|[\s:：,，._\-#/]+$/g, "").trim();
  return cleaned || fallback;
}

function titleOf(value: string | null | undefined, fallback: string): string {
  const chars = Array.from(humanFacingTitle(value, fallback));
  return chars.length > 72 ? `${chars.slice(0, 72).join("")}…` : chars.join("");
}

function bucketFor(at: Date, now: Date): { dayKey: string; period: BriefPeriod } | null {
  const item = shanghaiParts(at);
  const today = shanghaiParts(now);
  const yesterday = shanghaiParts(new Date(now.getTime() - 86_400_000));
  if (item.dayKey === today.dayKey || item.dayKey === yesterday.dayKey) return { dayKey: item.dayKey, period: periodOf(item.hour) };
  return at.getTime() > now.getTime() ? { dayKey: today.dayKey, period: periodOf(item.hour) } : null;
}

const taskTarget = (task: WorkTask, compose: boolean, draft: string): BriefContinueTarget => ({ kind: "task", threadId: task.threadId, taskId: task.id, compose, draft });
const threadTarget = (threadId: string, draft: string): BriefContinueTarget => ({ kind: "thread", threadId, taskId: null, compose: false, draft });

function workerAttention(worker: RssWorkerResponse | null, state: TodayBriefFeeds["workerState"]): string | null {
  if (state !== "ready") return null;
  if (worker === null || !worker.ok) return "暂时无法确认已设安排能否按时执行。";
  if (worker.setupReady === false) return "后台配置需要更新，已设安排可能无法按时执行。";
  if (!worker.registered) return "后台提醒还没开启，关窗口后已设安排不会执行。";
  if (!worker.running) return "后台暂未运行，已设安排可能无法按时执行。";
  if (worker.notifyEnabled !== true) return "系统通知尚未就绪，到点后可能看不到提醒。";
  return worker.notificationRoutingEnabled !== true ? "通知点击尚未接通，请在「我的提醒」查看结果。" : null;
}

export function buildTodayBrief(input: {
  now: Date; info: AppInfo | null; tasks: readonly WorkTask[]; tasksLoading: boolean; tasksError: string | null; feeds: TodayBriefFeeds;
}): TodayBriefModel {
  const footer = "普通对话照常使用，需要执行并验收时再创建任务。";
  const emptyLead = input.info?.workTasks && input.tasks.length === 0 && !input.tasksError ? "还没有工作任务，普通对话照常使用。" : null;
  if (!input.info) return { mode: "connecting", message: "正在连接工作区…", next: null, status: null, sections: [], footer: null, emptyLead: null };
  if (input.tasksLoading) return { mode: "reading", message: "正在读取当前会话的任务…", next: null, status: null, sections: [], footer, emptyLead: null };
  const feedsPending = input.feeds.remindersState === "loading" || input.feeds.inboxState === "loading" || input.feeds.workerState === "checking";
  const threadId = input.info.threadId;
  const cards: { bucket: { dayKey: string; period: BriefPeriod }; rank: number; card: BriefCard }[] = [];
  let sequence = 0;
  const currentBucket = () => {
    const nowParts = shanghaiParts(input.now);
    return { dayKey: nowParts.dayKey, period: periodOf(nowParts.hour) };
  };
  const push = (at: Date, rank: number, card: Omit<BriefCard, "key" | "at">, keepCurrent = false) => {
    const bucket = bucketFor(at, input.now) ?? (keepCurrent ? currentBucket() : null);
    if (bucket) cards.push({ bucket, rank, card: { ...card, key: `card-${sequence++}`, at: at.toISOString() } });
  };

  const summary = todayTaskSummary(input.info, input.tasks, false, input.tasksError);
  if (summary.state === "disabled") {
    push(input.now, 5, { eyebrow: "任务", title: "工作任务未启用", body: { kind: "text", text: summary.message }, risk: null, actions: threadId ? [{ label: "聊聊这个", tone: "primary", target: threadTarget(threadId, "工作任务还没启用。我们用普通对话继续，先不创建任务。") }] : [] }, true);
  } else if (summary.state === "failed") {
    push(input.now, 5, { eyebrow: "任务", title: "任务暂时读不出来", body: { kind: "text", text: humanError(summary.message, "任务读取失败，不代表没有任务。") }, risk: "不要据此判断没有任务，也不要重复创建。", actions: [] }, true);
  } else if (summary.state === "ready") {
    const active = input.tasks.filter((t) => ACTIVE_PHASES.has(workTaskPhase(t)));
    const directed = input.tasks.filter((t) => DIRECTION_PHASES.has(workTaskPhase(t)));
    const primary = selectCurrentTask(active);
    const newest = [...active, ...directed].map((t) => Date.parse(t.updatedAt)).filter(Number.isFinite).sort((a, b) => b - a)[0];
    const at = newest === undefined ? input.now : new Date(newest);
    const otherCount = [...active, ...directed].filter((t) => t.threadId !== threadId).length;
    const notes = [otherCount > 0 ? `含其他对话中的 ${otherCount} 项待处理任务。` : "已汇总当前工作区全部对话的任务。"];
    if (!primary && directed.length === 0) notes.unshift("当前没有待推进的任务。");
    else if (active.length > 1) notes.push(`另有 ${active.length - 1} 件也在进行。`);
    const actions: BriefAction[] = [];
    if (primary) {
      const name = titleOf(primary.goal, "当前任务");
      const compose = workTaskPhase(primary) === "ready" || workTaskPhase(primary) === "paused";
      actions.push(
        { label: "查看进度", tone: "primary", target: taskTarget(primary, compose, "") },
        { label: "聊聊这个", tone: "secondary", target: threadTarget(primary.threadId, `我想接着聊「${name}」。`) },
      );
    } else if (threadId && directed.length === 0 && input.tasks.length > 0) {
      const latest = [...input.tasks].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))[0];
      if (latest) actions.push({ label: "聊聊这个", tone: "primary", target: threadTarget(latest.threadId, `我想接着看「${titleOf(latest.goal, "这件任务")}」。`) });
    }
    const summaryTask = primary ?? directed[0] ?? input.tasks[0];
    if (summaryTask) {
      push(at, 1, {
        eyebrow: "当前任务", title: titleOf(summaryTask.goal, "当前任务"),
        taskId: summaryTask.id,
        body: {
          kind: "kpis", lead: primary ? taskStatusLabels[workTaskPhase(primary)] : null, notes,
          cells: [
            { label: "进行中", value: String(summary.ongoing), note: "待开始或继续" },
            { label: "待决定", value: String(summary.awaiting), note: "核对或验收" },
            { label: "已验收", value: String(summary.completed), note: "验收已通过" },
          ],
        },
        risk: directed.some((t) => workTaskPhase(t) === "needs_review") ? "有执行效果还没核对，不会自动重做。" : null,
        actions,
      }, true);
    }
    for (const task of directed) {
      const review = workTaskPhase(task) === "needs_review";
      push(new Date(task.updatedAt), 0, {
        eyebrow: task.threadId !== threadId ? "待确认 · 其他对话" : "待确认", title: titleOf(task.goal, "有一件事等你定方向"),
        taskId: task.id,
        body: { kind: "quote", note: taskStatusLabels[workTaskPhase(task)], text: review ? "执行效果还不确定。你想先核对，还是先把情况讲清楚？" : "交付在等你定方向。选一条只会打开对话。" },
        risk: review ? "执行效果还没核对，不会自动重做。" : "选一个方向不会自动通过，也不会自动退回。",
        actions: review ? [
          { label: "先核对效果", tone: "direction", target: taskTarget(task, false, "先核对这件任务里还不确定的执行效果。不要自动重做，也不要当成已经成功。") },
          { label: "先讲情况", tone: "direction", target: taskTarget(task, false, "先把这件任务现在的情况讲清楚。先不要继续执行。") },
        ] : [
          { label: "按交付看", tone: "direction", target: taskTarget(task, false, "按这次交付来看这件任务。先不要自动验收。") },
          { label: "退回再改", tone: "direction", target: taskTarget(task, false, "这件任务先退回再改。先不要当成已经验收。") },
        ],
      }, true);
    }
  }

  if (input.feeds.remindersState === "failed") {
    push(input.now, 4, { eyebrow: "提醒", title: "提醒暂时读不出来", body: { kind: "text", text: "读取失败不代表没有提醒。" }, risk: "不要据此判断没有提醒，也不要重复创建。", actions: [] }, true);
  }
  const remindersByBucket = new Map<string, TodayFeedReminder[]>();
  for (const reminder of input.feeds.reminders) {
    if (reminder.status === "已取消") continue;
    const at = reminder.at && Number.isFinite(Date.parse(reminder.at)) ? new Date(reminder.at) : input.now;
    const bucket = bucketFor(at, input.now) ?? (/已到点|失败|中断/.test(reminder.status) ? currentBucket() : null);
    if (!bucket) continue;
    const key = `${bucket.dayKey}:${bucket.period}`;
    remindersByBucket.set(key, [...(remindersByBucket.get(key) ?? []), reminder]);
  }
  for (const [key, list] of remindersByBucket) {
    const [dayKey, period] = key.split(":") as [string, BriefPeriod];
    const shown = list.slice(0, BRIEF_SUMMARY_LIMIT);
    const at = new Date(Math.max(...list.map((i) => (i.at && Number.isFinite(Date.parse(i.at)) ? Date.parse(i.at) : input.now.getTime()))));
    cards.push({
      bucket: { dayKey, period }, rank: 2,
      card: {
        key: `card-${sequence++}`, at: at.toISOString(), eyebrow: shown[0]?.eyebrow ?? "提醒", title: titleOf(shown[0]?.subject, "即将到来的安排"),
        body: { kind: "groups", groups: [{ title: "安排", lines: shown.map((i) => `${titleOf(i.subject, "安排")} · ${i.whenLabel} · ${i.status}`) }], more: list.length > shown.length ? `还有 ${list.length - shown.length} 条，打开对话可以一起看。` : null },
        risk: list.some((i) => /已到点|失败|中断/.test(i.status)) ? "有安排到点后还没有可靠结果。这不代表已经提醒到你。" : null,
        actions: threadId ? [{ label: "聊聊这个", tone: "primary", target: threadTarget(threadId, `我想接着看「${titleOf(shown[0]?.subject, "这条安排")}」。先别重复创建。`) }] : [],
      },
    });
  }

  if (input.feeds.inboxState === "failed") {
    push(input.now, 4, { eyebrow: "定时结果", title: "定时结果暂时读不出来", body: { kind: "text", text: "读取失败不代表没有结果，也不会当成已经成功。" }, risk: null, actions: [] }, true);
  }
  for (const item of input.feeds.inbox) {
    const at = Number.isFinite(Date.parse(item.at)) ? new Date(item.at) : input.now;
    const name = titleOf(item.subject, "定时结果");
    push(at, 3, {
      eyebrow: item.eyebrow || "定时结果", title: name,
      body: { kind: "text", text: [item.status, inboxNotificationNote(item.notification)].filter(Boolean).join(" ") },
      risk: item.attention ? "这次没有完成，不会自动重做。" : null,
      actions: threadId ? [{ label: "聊聊这个", tone: "primary", target: threadTarget(threadId, `我想接着看「${name}」的结果。先别把它当成已经送达。`) }] : [],
    });
  }

  if (feedsPending && cards.length === 0 && summary.state !== "failed" && summary.state !== "disabled") {
    return { mode: "reading", message: "正在准备今天的简报…", next: null, status: null, sections: [], footer, emptyLead: null };
  }

  const grouped = new Map<string, { bucket: { dayKey: string; period: BriefPeriod }; cards: { rank: number; at: string; card: BriefCard }[] }>();
  for (const item of cards) {
    const key = `${item.bucket.dayKey}:${item.bucket.period}`;
    const group = grouped.get(key) ?? { bucket: item.bucket, cards: [] };
    group.cards.push({ rank: item.rank, at: item.card.at, card: item.card });
    grouped.set(key, group);
  }
  const yesterdayKey = shanghaiParts(new Date(input.now.getTime() - 86_400_000)).dayKey;
  const sections = [...grouped.values()].map((group) => {
    const ordered = group.cards.slice().sort((a, b) => a.rank - b.rank || Date.parse(b.at) - Date.parse(a.at));
    const latest = ordered.map((i) => Date.parse(i.at)).filter(Number.isFinite).sort((a, b) => b - a)[0] ?? input.now.getTime();
    const stamp = shanghaiParts(new Date(latest)).stamp;
    return {
      key: `${group.bucket.dayKey}:${group.bucket.period}`, dayKey: group.bucket.dayKey, period: group.bucket.period,
      when: group.bucket.dayKey === yesterdayKey ? `昨天 ${stamp}` : stamp,
      name: (group.bucket.period === "morning" ? "晨间简报" : "晚间简报") as BriefName,
      cards: ordered.map((i) => i.card),
    };
  }).sort((a, b) => b.dayKey.localeCompare(a.dayKey) || (a.period === b.period ? 0 : a.period === "evening" ? -1 : 1));

  const worker = workerAttention(input.feeds.worker, input.feeds.workerState);
  const statusAction = (draft: string): BriefAction | null => threadId ? { label: "聊聊这个", tone: "primary", target: threadTarget(threadId, draft) } : null;
  let status: TodayBriefModel["status"] = null;
  if (input.info.runtimeRecovery) {
    status = { eyebrow: "连接", title: "助手连接已停止", body: "修正配置后重新连接。不会重做旧任务，也不会把没完成的事说成已经成功。", risk: "不会自动重试。", action: statusAction("助手连接停了。先别把没做完的事当成已经成功。") };
  } else if (!input.info.workspaceRoot && sections.length === 0) {
    status = { eyebrow: "连接", title: "还没有工作区", body: "对话仍然可以使用。提醒和定时结果要有工作区之后才会出现在简报里。", risk: null, action: statusAction("还没有工作区。我们先用对话继续。") };
  } else if (worker && input.feeds.remindersState === "ready" && input.feeds.reminders.length > 0) {
    status = { eyebrow: "后台", title: "定时安排提示", body: worker, risk: null, action: null };
  }

  return sections.length === 0
    ? { mode: "empty", message: null, next: nextBriefSlot(input.now), status, sections: [], footer, emptyLead }
    : { mode: "stream", message: null, next: null, status, sections, footer, emptyLead: null };
}

function feedEyebrow(kind: string | undefined): string {
  switch (kind) {
    case "reminder": return "提醒";
    case "todoist-brief": return "日报";
    case "rss-digest": return "资讯";
    default: return "定时";
  }
}

export function projectReminderFeeds(overview: AutomationOverview, now: Date): TodayFeedReminder[] {
  const clock = reminderClock(now);
  const reminders: TodayFeedReminder[] = [];
  for (const task of overview.scheduled) {
    if (!((task.status === "pending" && task.error === null) || task.status === "running")) continue;
    reminders.push({
      eyebrow: feedEyebrow(task.arrangement?.kind), subject: humanFacingTitle(task.promptPreview, "即将到来的安排"),
      whenLabel: localWhen(task.runAt, clock), at: task.runAt,
      status: scheduleStatusLabel(task.status, task.runAt, now, task.arrangement?.kind),
    });
  }
  for (const task of overview.recurring) {
    if (task.status === "cancelled") continue;
    reminders.push({
      eyebrow: feedEyebrow(task.arrangement?.kind), subject: humanFacingTitle(task.promptPreview, "重复安排"),
      whenLabel: task.nextRunAt ? localWhen(task.nextRunAt, clock) : "下次时间未定", at: task.nextRunAt,
      status: scheduleStatusLabel(task.status, task.nextRunAt, now, task.arrangement?.kind),
    });
  }
  return reminders;
}

export function projectInboxFeeds(list: TaskListV3, now: Date, isDismissed = (_task: TaskListV3["tasks"][number]) => false): TodayFeedInbox[] {
  return list.tasks.filter((task) => task.acknowledgedAt === null && task.status !== "cancelled" && !isSilentTaskCompletion(task) && !isDismissed(task)).slice(0, 6).map((task) => ({
    eyebrow: feedEyebrow(task.arrangement?.kind), subject: humanFacingTitle(task.resultPreview || task.promptPreview, "定时结果"),
    at: task.finishedAt ?? task.runAt, status: scheduleStatusLabel(task.status, task.runAt, now, task.arrangement?.kind),
    attention: task.status === "pending" && task.error !== null, notification: null,
  }));
}

export interface TodayFeedApi {
  getAutomationOverview?: () => Promise<AutomationResult<AutomationOverview>>;
  getTaskInbox?: () => Promise<AutomationResult<TaskListV3>>;
  rssWorkerStatus?: () => Promise<RssWorkerResponse>;
}

const optionalCall = <T,>(load: (() => Promise<T>) | undefined): Promise<T | null> => load ? load().catch(() => null) : Promise.resolve(null);

export async function loadTodayBriefFeeds(api: TodayFeedApi, now = new Date(), isDismissed?: (task: TaskListV3["tasks"][number]) => boolean): Promise<TodayBriefFeeds> {
  const [overview, inbox, worker] = await Promise.all([optionalCall(api.getAutomationOverview), optionalCall(api.getTaskInbox), optionalCall(api.rssWorkerStatus)]);
  return {
    reminders: overview?.ok ? projectReminderFeeds(overview.value, now) : [],
    remindersState: overview?.ok ? "ready" : "failed",
    inbox: inbox?.ok ? projectInboxFeeds(inbox.value, now, isDismissed) : [],
    inboxState: inbox?.ok ? "ready" : "failed",
    worker: worker ?? (api.rssWorkerStatus ? { ok: false, message: "" } : null),
    workerState: "ready",
  };
}

export interface WorkspaceWorkTasksState { tasks: WorkTask[]; loading: boolean; error: string | null }

export function useWorkspaceWorkTasks(enabled: boolean, refreshToken: number, workspaceRoot: string | null | undefined): WorkspaceWorkTasksState | null {
  const available = typeof window !== "undefined" && typeof window.runloom?.listWorkTasks === "function";
  const [state, setState] = useState<WorkspaceWorkTasksState>({ tasks: [], loading: enabled && available, error: null });
  const generation = useRef(0);
  const loadedWorkspace = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    const req = ++generation.current;
    if (!enabled || !available) {
      loadedWorkspace.current = undefined;
      setState({ tasks: [], loading: false, error: null });
      return;
    }
    const workspaceChanged = loadedWorkspace.current !== workspaceRoot;
    loadedWorkspace.current = workspaceRoot;
    if (workspaceChanged) setState({ tasks: [], loading: true, error: null });
    void window.runloom.listWorkTasks({ scope: "workspace" }).then((result) => {
      if (generation.current !== req) return;
      if (result.ok) setState({ tasks: result.value, loading: false, error: null });
      else setState({ tasks: [], loading: false, error: result.error.message });
    }).catch((cause: unknown) => {
      if (generation.current !== req) return;
      setState({ tasks: [], loading: false, error: cause instanceof Error ? cause.message : "工作任务读取失败" });
    });
    return () => { generation.current += 1; };
  }, [enabled, available, refreshToken, workspaceRoot]);
  return enabled && available ? state : null;
}

export function useTodayBriefFeeds(enabled: boolean, refreshToken: number, workspaceRoot?: string | null): TodayBriefFeeds {
  const [feeds, setFeeds] = useState<TodayBriefFeeds>(enabled ? checkingFeeds : hiddenFeeds);
  useEffect(() => {
    if (!enabled) {
      setFeeds(hiddenFeeds);
      return;
    }
    let active = true;
    setFeeds(checkingFeeds);
    const api = typeof window === "undefined" ? {} : window.runloom;
    const dismissals = workspaceRoot ? createTaskNoticeDismissals({
      getItem: (key) => window.localStorage.getItem(key),
      setItem: (key, value) => window.localStorage.setItem(key, value),
    }, workspaceRoot) : null;
    void loadTodayBriefFeeds(api, new Date(), dismissals?.has).then((next) => { if (active) setFeeds(next); });
    return () => { active = false; };
  }, [enabled, refreshToken, workspaceRoot]);
  return feeds;
}

export interface TodayPanelProps {
  info: AppInfo | null; tasks: readonly WorkTask[]; tasksLoading: boolean; tasksError: string | null;
  feeds?: TodayBriefFeeds; now?: Date; continueDisabled?: boolean;
  onContinue: (target: BriefAction["target"]) => void; onAutomation: () => void;
  onBackgroundSettings?: (() => void) | undefined;
  onOpenTask?: ((taskId: string) => void) | undefined;
}

export function TodayPanel(props: TodayPanelProps) {
  const [liveNow, setLiveNow] = useState(() => new Date());
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  useEffect(() => {
    if (props.now) return;
    const timer = window.setInterval(() => setLiveNow(new Date()), 60_000);
    return () => window.clearInterval(timer);
  }, [props.now]);
  const brief = buildTodayBrief({
    now: props.now ?? liveNow, info: props.info, tasks: props.tasks, tasksLoading: props.tasksLoading, tasksError: props.tasksError,
    feeds: props.feeds ?? { reminders: [], remindersState: "ready", inbox: [], inboxState: "ready", worker: { ok: true, registered: false, running: false, rssEnabled: false }, workerState: "ready" },
  });
  return <div className="personal-today">
    {brief.mode === "connecting" || brief.mode === "reading" ? <p className="today-task-message" role="status">{brief.message}</p> : null}
    {brief.mode === "empty" && brief.next ? <section className="today-card today-empty" aria-label="下一次简报">
      <p className="today-section-stamp">{brief.next.when}</p>
      <h2>{brief.next.name}</h2>
      <p>到了这个时段，这里会汇总当时的任务、提醒和连接状态。现在还没有可汇总的内容。</p>
      {brief.emptyLead ? <p>{brief.emptyLead}</p> : null}
    </section> : null}
    {brief.status ? (brief.status.eyebrow === "后台" ? <aside className="today-background-notice" aria-label={brief.status.title}>
      <p>{brief.status.body}</p>
      {props.onBackgroundSettings ? <button type="button" className="ghost" onClick={props.onBackgroundSettings}>查看设置</button> : null}
    </aside> : <section className="today-card today-status" aria-label={brief.status.title}>
      <p className="today-eyebrow">{brief.status.eyebrow}</p>
      <h3>{brief.status.title}</h3>
      <p>{brief.status.body}</p>
      {brief.status.risk ? <p className="today-risk" role="note">{brief.status.risk}</p> : null}
      {brief.status.action ? <BriefActions actions={[brief.status.action]} disabled={props.continueDisabled === true} onContinue={props.onContinue} /> : null}
    </section>) : null}
    {brief.sections.map((section) => {
      const open = expanded[section.key] === true;
      const shown = visibleBriefCards(section.cards, open);
      return <section className="today-section" key={section.key} aria-labelledby={`brief-${section.key}`}>
        <p className="today-section-stamp">{section.when}</p>
        <h2 id={`brief-${section.key}`}>{section.name}</h2>
        <div className="today-brief-list">
          {shown.map((card) => <TodayBriefCard
            key={card.key}
            card={card}
            continueDisabled={props.continueDisabled === true}
            onContinue={props.onContinue}
            onOpenTask={props.onOpenTask}
          />)}
        </div>
        {section.cards.length > shown.length || (open && section.cards.length > 3) ? <button type="button" className="today-expand" aria-expanded={open} onClick={() => setExpanded((current) => ({ ...current, [section.key]: !open }))}>{open ? "收起" : "展开更多"}</button> : null}
      </section>;
    })}
    <div className="today-quiet-links">
      <button type="button" className="personal-entry-card" onClick={props.onAutomation}><EntryCardContent title="查看我的提醒" description="查看提醒安排和已经收到的结果。" /></button>
    </div>
  </div>;
}

export function TodayBriefCard({ card, continueDisabled, onContinue, onOpenTask }: {
  card: BriefCard;
  continueDisabled: boolean;
  onContinue: TodayPanelProps["onContinue"];
  onOpenTask?: ((taskId: string) => void) | undefined;
}) {
  const taskId = card.taskId;
  const openTask = taskId && onOpenTask ? () => onOpenTask(taskId) : undefined;
  return <article
    className={`today-card today-brief-card${openTask ? " today-card-clickable" : ""}`}
    onClick={openTask ? (event) => {
      if (typeof Element !== "undefined" && event.target instanceof Element && event.target.closest("button, a")) return;
      openTask();
    } : undefined}
  >
    <p className="today-eyebrow">{card.eyebrow}</p>
    <h3>{openTask
      ? <button type="button" className="today-card-open" onClick={openTask}><span>{card.title}</span><ChevronRight size={16} aria-hidden="true" /></button>
      : card.title}</h3>
    <BriefCardBody body={card.body} />
    {card.risk ? <p className="today-risk" role="note">{card.risk}</p> : null}
    <BriefActions actions={card.actions} direction={card.actions.some((a) => a.tone === "direction")} disabled={continueDisabled} onContinue={onContinue} />
  </article>;
}

function BriefCardBody({ body }: { body: BriefBody }) {
  switch (body.kind) {
    case "kpis":
      return <>
        {body.lead ? <p className="today-lead">{body.lead}</p> : null}
        <div className="today-task-counts" aria-label="工作区任务的状态">
          {body.cells.map((cell) => <div key={cell.label}><span>{cell.label}</span><strong>{cell.value}</strong><small>{cell.note}</small></div>)}
        </div>
        {body.notes.map((note) => <p className="today-scope-note" key={note}>{note}</p>)}
      </>;
    case "groups":
      return <>
        {body.groups.map((group) => <div className="today-group" key={group.title}><h4>{group.title}</h4><ul>{group.lines.map((line) => <li key={line}>{line}</li>)}</ul></div>)}
        {body.more ? <p className="today-scope-note">{body.more}</p> : null}
      </>;
    case "quote":
      return <>{body.note ? <p className="today-lead">{body.note}</p> : null}<blockquote className="today-quote">{body.text}</blockquote></>;
    case "text":
      return <p>{body.text}</p>;
  }
}

function BriefActions({ actions, direction = false, disabled, onContinue }: {
  actions: readonly BriefAction[]; direction?: boolean; disabled: boolean; onContinue: TodayPanelProps["onContinue"];
}) {
  if (actions.length === 0) return null;
  return <div className={direction ? "today-directions" : "today-actions"} role={direction ? "group" : undefined} aria-label={direction ? "选择方向" : undefined}>
    {actions.map((action) => <button type="button" key={action.label} className={action.tone === "direction" ? "today-direction-chip" : action.tone === "primary" ? "btn-primary" : "btn-secondary"} disabled={disabled} onClick={() => onContinue(action.target)}>{action.label}</button>)}
  </div>;
}
