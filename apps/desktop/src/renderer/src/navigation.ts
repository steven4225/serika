import type { AppInfo } from "../../shared/ui-contract.js";
import type { RunResult } from "@serika/core";
import type { WorkTask } from "../../shared/work-tasks.js";

export type { ConversationDraft } from "../../shared/ui-contract.js";
/** An unavailable task stays a task target; loading must never route it to chat. */
export function bindTaskComposer(id: string | null, task: WorkTask | null):
  { kind: "chat" } | { kind: "task"; task: WorkTask | null } {
  return id === null ? { kind: "chat" } : { kind: "task", task: task?.id === id ? task : null };
}
/** Identity key shared by the in-memory cache and main-owned persistent storage. */
export function draftKey(info: Pick<AppInfo, "workspaceRoot" | "directory" | "threadId">): string {
  return JSON.stringify([info.workspaceRoot, info.directory, info.threadId]);
}
export function completionLabel(result: Pick<RunResult, "status" | "completion">): string {
  if (result.status === "cancelled") return "已停止 · 已执行的操作不会撤回";
  if (result.status === "timed_out") return "模型时间已用完，不是在等你确认 · 查看任务后再决定是否继续";
  switch (result.completion?.reason) {
    case "delivered": return "程序检查通过 · 任务验收见工作任务";
    case "needs_confirmation": return "需要你的确认 · 被拒绝的操作没有自动重试";
    case "needs_information": return "需要补充信息或启用所需能力";
    case "budget_exhausted": return "本轮额度已用完 · 任务尚未完成";
    case "needs_review": return "执行效果待核对 · 不会自动重做";
    default: return result.status === "completed" ? "本轮回复结束" : "本轮执行失败";
  }
}

export const SETTINGS_ROUTES = ["general", "capabilities", "memory", "advanced"] as const;

export type SettingsRoute = (typeof SETTINGS_ROUTES)[number];

const ROUTE_COPY: Record<SettingsRoute, { title: string; description: string }> = {
  general: { title: "通用与工作区", description: "外观、主对话模型预设、项目与授权目录、通知及快捷键。" },
  capabilities: { title: "能力与通道", description: "模块能力开关、自主执行沙箱、终端与电脑控制、MCP 及 Telegram 通道。" },
  memory: { title: "记忆与技能", description: "自动记忆策略、已加载的文本技能、命令配方与已审核经验。" },
  advanced: { title: "高级与诊断", description: "上下文与压缩、执行记录、数据位置、版本与备份。" },
};

export const settingsCopy = (route: SettingsRoute) => ROUTE_COPY[route];

export type DetailTab = "threads" | "tasks" | "records" | "memory" | "settings";

/** `route` only distinguishes settings pages; other tabs represent a single page each. */
export interface PersonalPage {
  tab: DetailTab;
  route: SettingsRoute;
}

const DETAIL_TITLES: Record<Exclude<DetailTab, "settings">, string> = {
  threads: "全部对话", tasks: "任务", records: "执行记录", memory: "记忆",
};

export function pageTitle(page: PersonalPage): string {
  return page.tab === "settings" ? settingsCopy(page.route).title : DETAIL_TITLES[page.tab];
}

const samePage = (a: PersonalPage, b: PersonalPage): boolean =>
  a.tab === b.tab && (a.tab !== "settings" || a.route === b.route);

/** Pages opened inside the pane stack up; top-level entries start fresh so back closes the pane. */
export function pagesAfterOpen(input: {
  stack: readonly PersonalPage[];
  current: PersonalPage | null;
  next: PersonalPage;
  fresh: boolean;
}): PersonalPage[] {
  if (input.fresh || !input.current) return [];
  if (samePage(input.current, input.next)) return [...input.stack];
  if (input.current.tab === "settings" && input.next.tab === "settings") return [...input.stack];
  const existing = input.stack.findIndex((page) => samePage(page, input.next));
  if (existing >= 0) return input.stack.slice(0, existing);
  return [...input.stack, input.current];
}

export function backFrom(stack: readonly PersonalPage[]): { page: PersonalPage | null; stack: PersonalPage[] } {
  if (stack.length === 0) return { page: null, stack: [] };
  return { page: stack[stack.length - 1]!, stack: stack.slice(0, -1) };
}

export function backLabel(stack: readonly PersonalPage[]): string {
  const below = stack[stack.length - 1];
  return below ? `返回${pageTitle(below)}` : "回到手札";
}

export type PersonalPill = "手札" | "任务" | "记忆" | "设置";

export function dashboardTabForDetail(detail: string): PersonalPill | null {
  if (detail === "tasks") return "任务";
  if (detail === "memory") return "记忆";
  return detail === "settings" || ["modules", "records", "context"].includes(detail) ? "设置" : null;
}
