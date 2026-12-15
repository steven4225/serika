import { settingsCopy, type SettingsRoute } from "./settings-model.js";

export const PERSONAL_SPLIT_KEY = "serika:personal-chat-fraction";
export const PERSONAL_SIDEBAR_KEY = "serika:personal-sidebar";
export const PERSONAL_COMPACT_BREAKPOINT = 906;

const DEFAULT_CHAT_FRACTION = 0.5;
const MIN_CHAT_FRACTION = 0.3;
const MAX_CHAT_FRACTION = 0.7;
const RIGHT_OUTER_GAP = 6;
const MIN_CHAT_WIDTH = 420;
const MIN_DASHBOARD_WIDTH = 480;

/** Single-column windows do not consume the saved split preference. */
export function clampChatFraction(width: number, requested: number): number {
  if (!Number.isFinite(width) || width < PERSONAL_COMPACT_BREAKPOINT) return DEFAULT_CHAT_FRACTION;
  const availableWidth = width - RIGHT_OUTER_GAP;
  const minimum = Math.max(MIN_CHAT_FRACTION, MIN_CHAT_WIDTH / availableWidth);
  const maximum = Math.min(MAX_CHAT_FRACTION, 1 - MIN_DASHBOARD_WIDTH / availableWidth);
  const fraction = Number.isFinite(requested) ? requested : DEFAULT_CHAT_FRACTION;
  return Math.max(minimum, Math.min(maximum, fraction));
}

export function loadChatFraction(raw: string | null): number {
  if (raw === null || raw.trim() === "") return DEFAULT_CHAT_FRACTION;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_CHAT_FRACTION;
  return Math.max(MIN_CHAT_FRACTION, Math.min(MAX_CHAT_FRACTION, parsed));
}

/** Missing or unknown values keep the dashboard open. Only an explicit collapse hides it. */
export function loadSidebarOpen(raw: string | null): boolean {
  return raw !== "collapsed";
}

export type DetailTab = "threads" | "tasks" | "reminders" | "arrangements" | "home" | "records" | "memory" | "pomodoro" | "settings";

/** A right-pane page. `route` only distinguishes settings pages. */
export interface PersonalPage {
  tab: DetailTab;
  route: SettingsRoute;
}

const DETAIL_TITLES: Record<Exclude<DetailTab, "settings">, string> = {
  threads: "全部对话", tasks: "任务", reminders: "提醒", arrangements: "定时安排与订阅", home: "工作区",
  records: "执行记录", memory: "记忆", pomodoro: "番茄钟",
};

export function pageTitle(page: PersonalPage): string {
  return page.tab === "settings" ? settingsCopy(page.route).title : DETAIL_TITLES[page.tab];
}

const samePage = (a: PersonalPage, b: PersonalPage) => a.tab === b.tab && (a.tab !== "settings" || a.route === b.route);

/**
 * Pages opened from inside the pane stack up so back and Esc return one level at a time.
 * Opening from the conversation or a top pill starts a fresh stack, so back closes the pane.
 */
export function pagesAfterOpen(input: { stack: readonly PersonalPage[]; current: PersonalPage | null; next: PersonalPage; fresh: boolean }): PersonalPage[] {
  if (input.fresh || !input.current) return [];
  if (samePage(input.current, input.next)) return [...input.stack];
  const existing = input.stack.findIndex(page => samePage(page, input.next));
  // Reopening a page already below us is a return, not a deeper level.
  if (existing >= 0) return input.stack.slice(0, existing);
  return [...input.stack, input.current];
}

/** One level up: the page below on the stack, or close the pane when nothing is below. */
export function backFrom(stack: readonly PersonalPage[]): { page: PersonalPage | null; stack: PersonalPage[] } {
  if (stack.length === 0) return { page: null, stack: [] };
  return { page: stack[stack.length - 1]!, stack: stack.slice(0, -1) };
}

export function backLabel(stack: readonly PersonalPage[]): string {
  const below = stack[stack.length - 1];
  return below ? `返回${pageTitle(below)}` : "回到手札";
}

export type PersonalPill = "手札" | "任务" | "记忆" | "设置";

/** Top pills are 手札, tasks, memory and settings. Reminders and their schedules live under 手札. */
export function dashboardTabForDetail(detail: string): PersonalPill | null {
  if (detail === "pomodoro" || detail === "reminders" || detail === "arrangements") return "手札";
  if (detail === "tasks") return "任务";
  if (detail === "memory") return "记忆";
  if (detail === "settings" || ["modules", "records", "context", "home"].includes(detail)) return "设置";
  return null;
}
