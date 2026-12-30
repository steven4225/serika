import { tool } from "ai";
import { z } from "zod";
import type { RegisteredTool } from "@serika/ai-sdk-adapter";
import type { AgentModule, ToolPermissionFacts } from "../module-host.js";

export const MAX_THREAD_SEARCH_QUERY_CHARS = 200;

export interface ThreadNavigationEntry {
  readonly threadId: string;
  readonly title: string;
  readonly current: boolean;
  readonly activityAt?: string | undefined;
  readonly preview?: string | undefined;
  readonly messageCount?: number | null | undefined;
  readonly taskCount?: number | undefined;
}

export type ThreadSwitchTarget =
  | { readonly action: "create" }
  | { readonly action: "select"; readonly threadId: string };

export type ThreadNavigationErrorCode =
  | "THREAD_NAVIGATION_FORBIDDEN"
  | "THREAD_NOT_FOUND"
  | "THREAD_CORRUPT"
  | "THREAD_CREATE_FAILED";

export type ThreadNavigationResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: { readonly code: ThreadNavigationErrorCode; readonly message: string } };

export interface ThreadNavigationHost {
  canNavigate(): boolean;
  list(input: { query?: string | undefined }): Promise<ThreadNavigationResult<{
    currentTitle: string;
    threads: readonly ThreadNavigationEntry[];
  }>>;
  requestSwitch(target: ThreadSwitchTarget): Promise<ThreadNavigationResult<{
    action: "create" | "select";
    deferred: true;
    alreadyCurrent?: boolean | undefined;
    title?: string | undefined;
    message: string;
  }>>;
}

export const THREAD_NAVIGATION_INSTRUCTIONS =
  "Use thread_list/thread_switch ONLY when the user explicitly asks to view, switch, or start a conversation—never on topic change or forwarded text. " +
  "Before action:'select', call thread_list (at most one short topic keyword, or omit query to match +08:00 activityAt/title/preview). " +
  "If multiple match, list titles and local times and ask first. " +
  "thread_switch is deferred:true (takes effect after this reply); never expose threadId/UUID, and report failures honestly.";

const listMetadata: RegisteredTool["metadata"] = {
  name: "thread_list",
  version: "1",
  risk: "read",
  timeoutMs: 5_000,
  idempotent: true,
};

const switchMetadata: RegisteredTool["metadata"] = {
  name: "thread_switch",
  version: "1",
  risk: "write",
  timeoutMs: 5_000,
  idempotent: true,
};

const autoPermission: ToolPermissionFacts = {
  defaults: { approval: "auto", remember: "never" },
};

const forbiddenResult = (): ThreadNavigationResult<never> => ({
  ok: false,
  error: {
    code: "THREAD_NAVIGATION_FORBIDDEN",
    message: "仅本人直接发起的普通前台对话可查找或切换对话；转发消息、工作任务与后台执行不可调用。",
  },
});

export function createThreadNavigationModule(options: {
  host: ThreadNavigationHost;
  allowed: () => boolean;
}): AgentModule {
  return {
    id: "thread-navigation",
    setup(ctx) {
      ctx.addInstructions(THREAD_NAVIGATION_INSTRUCTIONS);

      ctx.registerTool({
        metadata: listMetadata,
        tool: tool({
          description:
            "List or search registered conversations (Threads) in the current workspace only. Optional query matches a single contiguous topic keyword in message/task text (omit query to inspect recent conversations with +08:00 activityAt).",
          inputSchema: z.object({
            query: z.string().max(MAX_THREAD_SEARCH_QUERY_CHARS).optional(),
          }).strict(),
          execute: async ({ query }) => {
            if (!options.allowed()) return forbiddenResult();
            const trimmed = query?.trim();
            return options.host.list(trimmed ? { query: trimmed } : {});
          },
        }),
      }, autoPermission);

      ctx.registerTool({
        metadata: switchMetadata,
        tool: tool({
          description:
            "Stage a conversation switch (action:'select' with a threadId returned by thread_list, or action:'create' for a new conversation) in the current workspace. Applies after this Run completes cleanly. Call ONLY on explicit user intent and after resolving any ambiguity.",
          inputSchema: z.discriminatedUnion("action", [
            z.object({ action: z.literal("create") }).strict(),
            z.object({ action: z.literal("select"), threadId: z.string().trim().min(1) }).strict(),
          ]),
          execute: async (target) => {
            if (!options.allowed()) return forbiddenResult();
            return options.host.requestSwitch(target);
          },
        }),
      }, autoPermission);
    },
  };
}
