import type { RegisteredTool } from "@serika/ai-sdk-adapter";
import type { AgentModule } from "./module-host.js";

/**
 * Trusted embedding-only approval for the built-in, directory-bound task
 * list/get queries inside `task_read`. Neither tool names nor risk metadata
 * establish registration trust. Repeat schedule queries (`repeat_list` and
 * `repeat_get`) remain outside this auto-approval.
 * The caller must capture only the module constructed from its local TaskStore.
 */
export function createDirectoryTaskReadApproval(directory: string, primaryAgentId: string) {
  const trusted = new Map<string, RegisteredTool>();
  return {
    captureBuiltinModule(module: AgentModule): AgentModule {
      return {
        ...module,
        setup(context) {
          return module.setup({
            ...context,
            registerTool(registered, permission) {
              context.registerTool(registered, permission);
              if (registered.metadata.name === "task_read") {
                trusted.set(registered.metadata.name, registered);
              }
            },
          });
        },
      };
    },
    allows(input: { agentId: string; directory: string | undefined; toolName: string; toolInput?: unknown; registeredTool: RegisteredTool | undefined }): boolean {
      const action = typeof input.toolInput === "object" && input.toolInput !== null
        ? (input.toolInput as { action?: unknown }).action
        : undefined;
      return input.agentId === primaryAgentId && input.directory === directory &&
        input.toolName === "task_read" &&
        (action === "list" || action === "get") &&
        input.registeredTool !== undefined && trusted.get(input.toolName) === input.registeredTool;
    },
  };
}
