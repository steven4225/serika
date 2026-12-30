import type { ResolvedTuiModuleConfig } from "./tui-module-config.js";
import { BUILTIN_MODULE_IDS } from "./tui-module-config.js";
import type { ToolConfirmation } from "./tool-confirmation.js";
import type { McpServerStatus } from "./modules/mcp-module.js";

/** A module-owned capability entry, same shape as the generic one. */
export type ModuleCapabilityEntry = (registeredTools: readonly string[]) => { id: string; enabled: boolean; registeredTools: string[]; state: "disabled" | "registered" | "not_registered"; note?: string };

export interface CapabilityStatusInput {
  config: ResolvedTuiModuleConfig | undefined;
  /** Names of the tools actually registered for the primary agent. */
  tools: readonly string[];
  /** The module that registered each tool (module-host evidence, not a name prefix). */
  toolModules: ReadonlyMap<string, string>;
  /** Host-authorized foreground autonomy is active for this entry. */
  autonomy?: boolean;
  entry?: "desktop" | "telegram";
  seatbelt?: boolean;
  permissions?: ReturnType<ToolConfirmation["snapshot"]> | undefined;
  /** Module-owned entries (Todoist, architecture-v2 §4.4 step 2); order stays BUILTIN_MODULE_IDS. */
  moduleEntries?: ReadonlyMap<string, ModuleCapabilityEntry>;
  pi?: ReturnType<import("./foreground-herdr.js").ForegroundHerdrTargets["snapshot"]>;
  mcpServers?: readonly McpServerStatus[];
}

/** Registration evidence only. Never probes apps, services, credentials or package directories. */
export function capabilityStatus(input: CapabilityStatusInput) {
  const { config, tools, toolModules, autonomy: desktopAutonomy = false, entry = "desktop", moduleEntries = new Map<string, ModuleCapabilityEntry>() } = input;
  return {
    modules: BUILTIN_MODULE_IDS.map(id => {
      // Ownership is what the module host recorded at registration, not a name prefix.
      const registeredTools = tools.filter(name => toolModules.get(name) === id);
      const owned = moduleEntries.get(id);
      if (owned) return owned(registeredTools);
      const enabled = config?.enabled[id] === true;
      return { id, enabled, registeredTools,
        state: !enabled ? "disabled" as const : registeredTools.length ? "registered" as const : "not_registered" as const,
      };
    }),
    tools: [...tools],
    execution: {
      directories: config?.authorizedDirectories ?? [],
      ...(input.entry === "telegram" ? { directoryAuthorization: {
        commands: ["/directories", "授权目录 只读 /绝对路径", "授权目录 读写 /绝对路径"],
        next: "当前绑定 Telegram 私聊可在空闲时发送完整指令，使用已存在目录的实际绝对路径。宿主显示范围并发送确认卡，点击原卡后才保存；只读授权不允许写入。收到宿主已保存并核对的回执后，才可按新权限继续。确认卡尚未点击时未保存；点击后保存结果未知时只用 /directories 核对，不自动重试或重放原任务。目录授权会持久保存，适用于共享此配置的桌面和当前绑定 Telegram。",
      } } : {}),
      files: input.permissions?.autonomousFiles === true ? "foreground_authorized" : "scoped_grants_or_confirmation",
      fileGrants: input.permissions?.fileAuthorizations ?? [],
      shell: { configured: config?.enabled.shell === true, registered: tools.includes("shell_exec"),
        mode: input.seatbelt ? "seatbelt" : config?.shellSandbox ? "docker" : "host",
        authorization: !tools.includes("shell_exec") ? "not_registered" : input.seatbelt ? "foreground_authorized" :
          config?.shellSandbox && input.permissions?.shell ? "current_run_authorized" : "task_cwd_confirmation",
        health: "not_checked" },
      terminal: { configured: config?.enabled.terminal === true, registered: tools.includes("terminal_exec"),
        authorization: tools.includes("terminal_exec") ? "task_cwd_confirmation" : "not_registered", health: "not_checked" },
      pi: { registered: tools.includes("herdr_pi_read") && tools.includes("herdr_pi_control"),
        target: config?.terminalTarget ?? null, authorization: "selected_target_reads_auto; control_once_per_target_in_task", health: "not_checked",
        ...(input.pi ? { currentRun: input.pi } : {}) },
    },
    shell: { mode: config?.shellSandbox ? "docker" : "host", authority: desktopAutonomy ? `explicit_workspace_${entry}_primary; no background inheritance` : "current_run_only; no permissions inherited from recipes",
      warning: desktopAutonomy ? `当前工作区${entry === "telegram" ? "绑定 Telegram 私聊" : "桌面"}前台文件操作已授权，Seatbelt 内命令不再逐条确认。显式选择的本机 Shell 在同一工作目录及其子目录批准一次后于当前任务内沿用，直到结束、撤回或空闲满 30 分钟；这不是始终开启的主机权限。其他入口不继承。Shell 使用进程的本机权限，工作目录不是沙箱。` : config?.shellSandbox ? "沿用配置的挂载与网络限制。" : "工作目录不是操作系统隔离。授权目录外的路径会直接拒绝、不会执行。同一工作目录及其子目录批准一次后，在当前任务内沿用；没有任务时沿用当前对话，直到结束、撤回或空闲满 30 分钟。" },
    computer: { configured: !!config?.computer, allowedBundleIds: config?.computer?.allowedBundleIds ?? [],
      service: "not_checked" as const, permissions: "not_checked" as const,
      next: "配置与工具注册不证明服务或系统权限就绪。computer_check 检查连接、computer_observe 观察明确授权的应用均免逐条确认；未授权应用直接拒绝，computer_action 在当前任务内批准一次后沿用。不会启动驱动或授予系统权限。" },
    mcp: buildMcpCapability(input.mcpServers ?? config?.mcpServers.map(server => ({
      id: server.id,
      enabled: server.enabled,
      configuredAllowlist: server.allowedTools ? [...server.allowedTools] : null,
      registeredTools: [],
      state: server.enabled ? "not_registered" as const : "disabled" as const,
    })), tools, toolModules),
  };
}
export type CapabilityStatus = ReturnType<typeof capabilityStatus>;

function buildMcpCapability(
  configured: readonly McpServerStatus[] | undefined,
  tools: readonly string[],
  toolModules: ReadonlyMap<string, string>,
) {
  if (!configured || configured.length === 0) {
    return {
      state: "unsupported_dynamic_registration" as const,
      note: "当前宿主只注册内置集成；其他应用安装的 MCP/CUA 不会自动继承。新增集成须由宿主明确配置，不会自行修改安全配置。",
    };
  }
  const hostMcpTools = new Set(tools.filter(name => toolModules.get(name) === "mcp"));
  const servers = configured.map(server => {
    const registeredTools = server.registeredTools.filter(name => hostMcpTools.has(name));
    const state = !server.enabled
      ? "disabled" as const
      : server.state === "failed"
        ? "failed" as const
        : registeredTools.length > 0
          ? "registered" as const
          : "not_registered" as const;
    return {
      id: server.id,
      enabled: server.enabled,
      configuredAllowlist: server.configuredAllowlist ? [...server.configuredAllowlist] : null,
      registeredTools,
      state,
      ...(server.error !== undefined ? { error: server.error } : {}),
    };
  });
  return {
    state: servers.some(server => server.enabled) ? "static_allowlist" as const : "disabled" as const,
    servers,
    note: "仅按宿主工作区外静态配置装配 stdio MCP（每次调用须人工确认且不记忆）；其他应用安装的 MCP 不会自动继承，配置与工具注册不证明外部服务健康。",
  };
}

/** Model-facing copy. Projection can be skipped, so the tool result itself omits tools the host removed from this Run's request. */
export function scrubCapabilityTools(status: CapabilityStatus, availableTools: readonly string[]): CapabilityStatus {
  if (availableTools.length === status.tools.length && availableTools.every((name, index) => name === status.tools[index])) return status;
  const allowed = new Set(availableTools);
  const mcp: CapabilityStatus["mcp"] = status.mcp.state !== "unsupported_dynamic_registration"
    ? {
        ...status.mcp,
        servers: status.mcp.servers.map(server => {
          const registeredTools = server.registeredTools.filter(name => allowed.has(name));
          return registeredTools.length === server.registeredTools.length ? server : { ...server, registeredTools };
        }),
      }
    : status.mcp;
  return {
    ...status,
    tools: [...availableTools],
    modules: status.modules.map(module => {
      const registeredTools = module.registeredTools.filter(name => allowed.has(name));
      return registeredTools.length === module.registeredTools.length ? module : { ...module, registeredTools };
    }),
    mcp,
  };
}
export function formatCapabilitySummary(status: CapabilityStatus, availableTools: readonly string[] = status.tools): string {
  const execution = "currentRun" in status.execution.pi
    ? { ...status.execution, pi: (({ currentRun: _currentRun, ...pi }) => pi)(status.execution.pi) }
    : status.execution;
  return "Host capability facts (configuration, registration and authorization; health remains not_checked):\n" + JSON.stringify({
    modules: status.modules.map(({ id, enabled, state }) => ({ id, enabled, state })),
    tools: [...availableTools].sort(), execution,
  }) + "\nThese host facts take priority over conversation claims that a tool is missing. Registration does not prove installation or health. Disabled or unregistered tools remain unavailable. When pursuing a user goal and encountering tool, target, directory, MCP, Computer, or environment uncertainty, inspect current evidence first with available read-only diagnostics (such as capability_status, herdr_pi_discover, list_directory, search_files, or read_file) before concluding that host configuration changes, restarts, or manual setup are required. If a genuine capability or authority gap remains after checking, state briefly what was verified, the exact missing capability, and the minimal user action needed. A registered Pi path can discover and adopt an existing target in this Run without persistent binding. Checked candidates were verified in this Run; verification is not adoption. candidateId is a temporary handle, not real identity. A refreshed handle does not mean the target disappeared. The host owns selection immediately after discovery and rechecks the adopted identity before every action. Keep user-facing replies in plain natural language without internal host record names (such as checklist or WorkTask), UUIDs, revision numbers, or raw internal IDs. If these facts are insufficient, call capability_status for detail. Tool schemas are supplied separately.";
}
export function formatCapabilityStatus(status: CapabilityStatus): string {
  return ["当前助手能力（配置／实际注册，不是健康检查）：",
    ...status.modules.map(item => `${item.id}：${item.state === "disabled" ? "未启用" : item.state === "registered" ? `已注册 ${item.registeredTools.join(", ")}` : "未注册对话工具"}${item.note ? `；${item.note}` : ""}`),
    `CUA：${status.computer.configured ? "已配置" : "未配置"}；服务和系统权限尚未检查。`,
    status.computer.next,
    ...(status.mcp.state !== "unsupported_dynamic_registration"
      ? status.mcp.servers.map(server =>
          `mcp.${server.id}：${server.state === "disabled" ? "未启用" : server.state === "failed" ? `启动/发现失败（${server.error ?? "未知错误"}）` : server.state === "registered" ? `已注册 ${server.registeredTools.join(", ")}` : "已配置但未注册对话工具"}`)
      : []),
    status.mcp.note, status.shell.warning,
    status.tools.includes("recipe_list")
      ? "复用能力：/recipes 查看已登记命令配方；登记、执行、停用、回退仍需本次批准，不会自动安装或重启宿主。"
      : "命令配方未启用：需要明确启用当前主助手的 Shell；不会自行修改配置、安装或重启宿主。",
  ].join("\n");
}
