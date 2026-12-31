import type { AutomationOverview, CapabilityStatus, ContextDiagnostics } from "@serika/assistant";
import { contextBudgetThresholds } from "@serika/assistant/browser";
import { ChevronRight } from "lucide-react";
import React, { Fragment, useCallback, useEffect, useReducer, useRef, useState, type ReactNode } from "react";
import { buildStatus, workerBuildStatus, type AppBuildInfo, type DesktopBuildManifest, type SourceRevision } from "../../../shared/build-identity.js";
import {
  contextErrorText, contextInputBudget, contextOverview, contextPanelReducer, contextUsageLabel,
  humanFacingTitle, initialContextPanel, isRawIdentifier, preparationLabel,
  type AppInfo, type ComputerConnectionCheck, type ComputerConnectionView, type DirectoryAuthorization,
  type HerdrPane, type HerdrSession, type InspectedModelPreset, type ModelThinkingMode,
  type NotificationReadinessStatus, type PendingHerdrSelection, type ResidentServiceState,
  type RestorePreview, type RestoreResult, type RssWorkerResponse,
  type TelegramAccountStatus, type TelegramBindingRunState, type TelegramBindingStatus,
  type TelegramStatus,
} from "../../../shared/ui-contract.js";
import { settingsRefreshNeedsRemount } from "../app/runtime-store.js";
import { SerikaMark } from "../icons.js";
import { NotificationSettingsButton } from "../work-tasks.js";
import { SETTINGS_ROUTES, settingsCopy, type SettingsRoute } from "../navigation.js";
import { FailureAlert } from "./conversation.js";
import { PageHeader, type PageBack } from "./today.js";

export { SETTINGS_ROUTES, settingsCopy, settingsRefreshNeedsRemount, type SettingsRoute };

export function settingsRouteForInitial(initial: false | "modules" | "context" | "directories" | "models"): SettingsRoute {
  return initial === "context" ? "advanced" : initial === "modules" ? "capabilities" : "general";
}

const moduleEnabled = (info: AppInfo, id: string): boolean | null => {
  if (!Array.isArray(info.modules)) return null;
  const found = info.modules.find((item) => Boolean(item) && item.id === id);
  return typeof found?.enabled === "boolean" ? found.enabled : null;
};

function mcpSummary(mcp: CapabilityStatus["mcp"] | undefined): string {
  if (!mcp) return "MCP 未就绪";
  if (mcp.state === "unsupported_dynamic_registration") return "MCP 未配置";
  if (!Array.isArray(mcp.servers)) return "MCP 未就绪";
  if (mcp.servers.length === 0) return "MCP 未配置";
  const enabledServers = mcp.servers.filter((server) => Boolean(server) && server.enabled === true && server.state !== "disabled");
  if (enabledServers.length === 0) return "MCP 全部未启用";
  const failed = enabledServers.filter((server) => server.state === "failed").length;
  return failed > 0
    ? `MCP 已启用 ${enabledServers.length}/${mcp.servers.length}（${failed} 个启动失败）`
    : `MCP 已启用 ${enabledServers.length}/${mcp.servers.length}`;
}

/** Answers "is anything configured?" truthfully from AppInfo without claiming external service health. */
export function settingsRowStatus(
  section: "connectors" | "devices" | string,
  info: AppInfo | null | undefined,
  mcp: CapabilityStatus["mcp"] | undefined = info?.capabilities?.mcp,
): string | null {
  if (!info || (section !== "connectors" && section !== "devices")) return null;
  if (info.runtimeRecovery) return "连接未恢复，当前状态未确认";
  if (section === "connectors") {
    const todoist = moduleEnabled(info, "todoist");
    const todoistLabel = todoist === null ? "Todoist 未确认" : todoist ? "Todoist 已开启" : "Todoist 未开启";
    return `${todoistLabel} · ${mcpSummary(mcp)}`;
  }
  if (!info.computer || typeof info.computer.enabled !== "boolean") return "状态未确认";
  if (!info.computer.enabled) return "未启用";
  const bundleCount = Array.isArray(info.computer.allowedBundleIds)
    ? info.computer.allowedBundleIds.filter((id) => typeof id === "string" && id.trim().length > 0).length
    : 0;
  const apps = bundleCount > 0 ? `允许控制 ${bundleCount} 个应用` : "未配置允许应用";
  return moduleEnabled(info, "computer") === false ? `连接已设置 · ${apps} · 能力已关闭` : `已启用 · ${apps}`;
}

export function RowGroup({ children, label }: { children: ReactNode; label?: string }) {
  return <div className="settings-group" {...(label ? { role: "group", "aria-label": label } : {})}>{children}</div>;
}

export function NavigationRow({ title, description, disabled = false, onOpen }: { title: string; description: string; disabled?: boolean; onOpen: () => void }) {
  return <button type="button" className="settings-row" disabled={disabled} onClick={onOpen}>
    <span className="settings-row-copy"><strong>{title}</strong><small>{description}</small></span>
    <ChevronRight size={16} aria-hidden="true" />
  </button>;
}

export function SettingsFrame({ route, back, onSelectRoute, children }: {
  route: SettingsRoute; back: PageBack; onSelectRoute?: (route: SettingsRoute) => void; children: ReactNode;
}) {
  const copy = settingsCopy(route);
  const bodyRef = useRef<HTMLDivElement>(null);
  const scrollPositions = useRef(new Map<SettingsRoute, number>());
  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = scrollPositions.current.get(route) ?? 0;
  }, [route]);
  return <div className="personal-settings">
    <PageHeader key={route} title={copy.title} description={copy.description} back={back} />
    <nav className="personal-segments settings-tabs" aria-label="设置分类">
      {SETTINGS_ROUTES.map((item) => <button
        key={item}
        type="button"
        aria-current={route === item ? "page" : undefined}
        onClick={() => onSelectRoute?.(item)}
      >{settingsCopy(item).title}</button>)}
    </nav>
    <div ref={bodyRef} className="personal-settings-body" onScroll={() => {
      if (bodyRef.current) scrollPositions.current.set(route, bodyRef.current.scrollTop);
    }}>{children}</div>
  </div>;
}

export function SettingPaths({ children, label }: { children: ReactNode; label?: string }) {
  return <div className="setting-paths" {...(label ? { role: "group", "aria-label": label } : {})}>{children}</div>;
}

export function SettingSaveBar({ changed, unsaved, error, save, secondary }: {
  changed: boolean; unsaved: string; error: string | null;
  save: { label: string; disabled: boolean; onSave: () => void }; secondary?: ReactNode;
}) {
  return <>
    <div className="setting-save-bar">
      {secondary ? <div className="setting-save-secondary">{secondary}</div> : null}
      {changed ? <span className="setting-save-state" role="status">{unsaved}</span> : null}
      <button type="button" className="btn-primary" disabled={save.disabled} onClick={save.onSave}>{save.label}</button>
    </div>
    {error ? <p role="alert" className="error">{error}</p> : null}
  </>;
}

export function thinkingModeLabel(mode: ModelThinkingMode): string {
  switch (mode) {
    case "off": return "思考：关";
    case "on": return "思考：开";
    case "low": return "思考：低";
    case "medium": return "思考：中";
    case "high": return "思考：高";
  }
}

export function formatContextWindowLabel(tokens: number): string {
  if (tokens >= 1000 && tokens % 1000 === 0) return `${tokens / 1000}K 窗口`;
  if (tokens >= 1024 && tokens % 1024 === 0) return `${tokens / 1024}K 窗口`;
  return `${tokens.toLocaleString("en-US")} tokens`;
}

export function presetOptionLabel(preset: InspectedModelPreset): string {
  const parts = [preset.label];
  if (preset.thinking !== "off") parts.push(thinkingModeLabel(preset.thinking));
  if (preset.credential === "missing") parts.push("未配置密钥");
  return parts.join(" · ");
}

function useModelPresetSwitch(info: AppInfo | null, busy: boolean, onFailure: (message: string) => void) {
  const [savingId, setSavingId] = useState<string | null>(null);
  const locked = !info || busy || savingId !== null || !!info.runtimeRecovery || typeof window === "undefined" || !window.runloom.setModelPreset;
  const selectPreset = async (presetId: string) => {
    const expectedPresetId = info?.models?.activePreset ?? null;
    if (!presetId || presetId === expectedPresetId || locked) return;
    setSavingId(presetId);
    try {
      await window.runloom.setModelPreset!({ presetId, expectedPresetId });
    } catch (cause) {
      onFailure(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSavingId(null);
    }
  };
  return { locked, savingId, selectPreset };
}

export function ModelPresetBadge({ info, busy, onError }: { info: AppInfo | null; busy: boolean; onError: (message: string) => void }) {
  const { locked, savingId, selectPreset } = useModelPresetSwitch(info, busy, (message) => onError(`模型预设未切换：${message}`));
  const presets = info?.models?.presets;
  if (!info || !presets || presets.length === 0) {
    return <span className="serika-model-name" title="当前配置的模型；不代表本轮已联网验证">{info?.modelId ?? info?.modelAlias ?? "连接中"}</span>;
  }
  const activeId = info.models?.activePreset ?? "";
  const active = presets.find((item) => item.id === activeId);
  const title = busy || savingId !== null
    ? "当前正在执行或等待确认，空闲后可切换模型预设"
    : active ? `${active.label} · ${formatContextWindowLabel(active.contextWindowTokens)} · ${thinkingModeLabel(active.thinking)}` : "当前使用默认模型；空闲时可选择模型预设";
  return <select className="serika-model-select" aria-label="主对话模型预设" value={activeId} disabled={locked} title={title} onChange={(e) => void selectPreset(e.target.value)}>
    {activeId === "" ? <option value="" disabled>选择模型预设…</option> : null}
    {presets.map((preset) => <option key={preset.id} value={preset.id} disabled={preset.credential === "missing"}>{presetOptionLabel(preset)}</option>)}
  </select>;
}

export type GlobalShortcutAction = "toggle-sidebar" | "new-chat" | "open-settings";

export interface GlobalShortcutEvent {
  readonly key: string;
  readonly metaKey: boolean;
  readonly ctrlKey: boolean;
  readonly altKey: boolean;
  readonly shiftKey: boolean;
  readonly isComposing?: boolean;
  readonly repeat?: boolean;
  readonly defaultPrevented?: boolean;
  readonly target?: EventTarget | { readonly tagName?: string; readonly isContentEditable?: boolean } | null;
}

function isEditableShortcutTarget(target: GlobalShortcutEvent["target"]): boolean {
  if (!target || typeof target !== "object") return false;
  if ("isContentEditable" in target && target.isContentEditable === true) return true;
  if ("tagName" in target && typeof target.tagName === "string") {
    const tag = target.tagName.toUpperCase();
    return tag === "INPUT" || tag === "TEXTAREA";
  }
  return false;
}

export function matchGlobalShortcut(event: GlobalShortcutEvent): GlobalShortcutAction | null {
  if (event.defaultPrevented || event.isComposing || event.repeat) return null;
  if (event.altKey || event.shiftKey) return null;
  if (event.metaKey === event.ctrlKey) return null;
  const key = event.key.toLowerCase();
  if (event.ctrlKey && !event.metaKey && (key === "b" || key === "n") && isEditableShortcutTarget(event.target)) {
    return null;
  }
  if (key === "b") return "toggle-sidebar";
  if (key === "n") return "new-chat";
  if (key === ",") return "open-settings";
  return null;
}

const SHORTCUTS = [["搜索", "⌘K 或 Ctrl+K"], ["发送", "Enter"], ["换行", "Shift + Enter"], ["显示或隐藏窗口", "⌥Space"], ["返回上一级", "Esc"], ["收起/展开侧栏", "⌘/Ctrl+B"], ["新建对话（空闲时）", "⌘/Ctrl+N"], ["打开设置", "⌘/Ctrl+,"]] as const;

export function SettingsGeneral({ info = null, appearance, busy, onAppearance }: { info?: AppInfo | null; appearance: "dark" | "light"; busy: boolean; onAppearance: () => void }) {
  const [modelError, setModelError] = useState<string | null>(null);
  const presets = info?.models?.presets ?? [];
  const activePreset = presets.find((item) => item.id === info?.models?.activePreset) ?? null;
  const modelSummary = activePreset
    ? `${formatContextWindowLabel(activePreset.contextWindowTokens)} · ${thinkingModeLabel(activePreset.thinking)}${activePreset.credential === "missing" ? " · 未配置密钥" : ""}`
    : presets.length > 0 ? "当前使用默认模型；空闲时可切换预设。" : "当前配置的模型；不代表本轮已联网验证。";
  return <section className="settings-detail" aria-label="通用">
    <RowGroup>
      <div className="settings-row" role="group">
        <span className="settings-row-copy"><strong>外观</strong><small>{appearance === "dark" ? "深色" : "浅色"}</small></span>
        <button type="button" className="btn-secondary" aria-label={appearance === "dark" ? "切换为浅色外观" : "切换为深色外观"} onClick={onAppearance}>{appearance === "dark" ? "浅色" : "深色"}</button>
      </div>
      {info ? <div className="settings-row" role="group">
        <span className="settings-row-copy"><strong>主对话模型</strong><small>{modelSummary}</small></span>
        <ModelPresetBadge info={info} busy={busy} onError={setModelError} />
      </div> : null}
    </RowGroup>
    {modelError ? <FailureAlert text={modelError} /> : null}
    <details className="setting-block setting-fold">
      <summary>键盘快捷键速查</summary>
      <ul className="settings-shortcuts" aria-label="快捷键">{SHORTCUTS.map(([name, binding]) => <li key={name}><strong>{name}</strong><span>{binding}</span></li>)}</ul>
    </details>
  </section>;
}

export const memoryAutomationLabel = (m: { enabled: boolean; autoConsolidate: boolean }) => `记忆自动整理：${m.enabled && m.autoConsolidate ? "开" : "关"}`;

const CAPABILITY_LABELS: Record<string, [string, string]> = {
  pomodoro: ["番茄钟", "开始、查看和取消专注计时。"],
  "read-file": ["工作区文件", "读取、创建和编辑已授权目录内的文件。"],
  memory: ["长期记忆", "记住你的偏好与事实，在之后的对话中按需引用。"],
  task: ["定时任务", "创建提醒与定期安排，由后台服务处理到期事项。"],
  todoist: ["Todoist", "查询外部待办任务。"],
  terminal: ["本地终端控制", "连接本机 CLI 与固定 Herdr 终端会话，按任务范围授权操作。"],
  shell: ["命令执行", "运行工作区命令，展示实时进度与执行回执。"],
  web: ["网页与信息来源", "获取公开网页正文，可配合搜索与 RSS 使用。"],
  computer: ["本机应用控制", "控制已配置允许的桌面应用界面。"],
};

export function CapabilitiesPanel({ info, modules, busy = false, initialError = null }: {
  info: AppInfo; modules: NonNullable<AppInfo["modules"]> | undefined; busy?: boolean; initialError?: string | null;
}) {
  const unavailable = info.runtimeRecovery !== undefined;
  const [selection, setSelection] = useState<{ id: string; enabled: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(initialError ? `未应用：${initialError}` : null);
  const apply = async () => {
    if (!selection || busy || unavailable || saving || !window.runloom.setModuleEnabled) return;
    setSaving(true);
    setError(null);
    try {
      await window.runloom.setModuleEnabled({ ...selection, expectedEnabled: !selection.enabled });
    } catch (cause) {
      setError(`未应用：${cause instanceof Error ? cause.message : String(cause)}`);
    } finally {
      setSaving(false);
    }
  };
  return <section className="capability-page" aria-label="能力开关">
    {busy ? <p className="hint" role="status">当前正在处理，结束后才能更改能力。</p> : null}
    {unavailable ? <p className="error" role="status">连接未恢复。以下是上次连接的配置，不能当作当前生效状态；重新连接后再更改能力。</p> : null}
    {error ? <p className="error" role="alert">{error}</p> : null}
    {selection ? <div className="capability-confirm" role="group" aria-label="确认能力变更">
      <strong>{selection.enabled ? "开启" : "关闭"}{CAPABILITY_LABELS[selection.id]?.[0] ?? "这项能力"}？</strong>
      {selection.id !== "pomodoro" ? <p className="hint">空闲时重新加载助手能力。番茄钟和已有后台安排继续，当前对话和未发送草稿保留。</p> : null}
      <p>{selection.id === "task" ? "只更改助手创建和查询安排的能力；已保存的安排和后台服务继续运行。暂停安排请到任务页的定时安排中操作。"
        : selection.id === "memory" ? "关闭后不再引用记忆或整理记忆，已保存的记忆和候选不会删除。重新开启沿用原来的写入策略。"
        : selection.id === "pomodoro" ? (selection.enabled ? "重新开启计时能力，不恢复之前已经结束的计时。" : "关闭并结束当前计时；重新开启不会恢复原计时。")
        : selection.id === "todoist" && selection.enabled ? "开启前需在可信环境文件中设置 TODOIST_API_TOKEN；应用不会替你创建凭据，下一次对话将使用新的能力配置。"
        : selection.id === "computer" && selection.enabled ? "开启能力不会自动安装驱动、增添允许应用或申请 macOS 系统权限；实际操作仍按当前授权确认。"
        : "下一次对话将使用新的能力配置。开启能力不等于免确认执行，已保存的数据保留，操作按当前授权执行。"}</p>
      <div className="actions">
        <button type="button" className="btn-primary" disabled={busy || unavailable || saving} onClick={() => void apply()}>{saving ? "正在应用…" : "保存并应用"}</button>
        <button type="button" className="btn-secondary" disabled={saving} onClick={() => {
          setSelection(null);
          setError(null);
        }}>取消</button>
      </div>
    </div> : null}
    <div className="capability-list">{modules === undefined ? <p>未收到模块配置，请重新连接。</p> : modules.length === 0 ? <p>这一页没有可开关的能力。</p> : <>
      {modules.map((module) => {
        const [name, description] = CAPABILITY_LABELS[module.id] ?? ["这项能力", "当前配置里的一项能力。"];
        const switchDisabled = busy || unavailable || saving || !info.configPath || typeof window === "undefined" || !window.runloom.setModuleEnabled;
        const showAutonomy = module.id === "shell" && Boolean(info.autonomy);
        const showHerdr = module.id === "terminal" && module.enabled;
        const showComputer = module.id === "computer" && module.enabled;
        return <div className="capability-row" key={module.id}>
          <div className="capability-row-main">
            <div className="capability-row-head">
              <div className="capability-row-copy">
                <strong>{name}</strong>
                <p>{description}</p>
                {module.id === "memory" ? <small>{memoryAutomationLabel(info.memory)}</small> : null}
                {module.id === "web" && module.enabled ? <small>搜索：{info.moduleOptions?.webSearch ? "已开启" : "未开启"} · RSS：{info.moduleOptions?.webFeed ? "已开启" : "未开启"}</small> : null}
                {module.id === "task" ? <small>关窗后执行需在「常规 → 后台与通知」单独启用。</small> : null}
                {module.id === "todoist" && !module.enabled ? <small>需先在可信环境文件中配置 TODOIST_API_TOKEN。</small> : null}
                {module.id === "computer" ? <small>已配置允许应用 {info.computer.allowedBundleIds.length} 个</small> : null}
              </div>
              <div className="capability-control">
                <button type="button" role="switch" aria-checked={module.enabled} aria-label={`${module.enabled ? "关闭" : "开启"}${name}`} className={`capability-switch${module.enabled ? " is-on" : ""}`} disabled={switchDisabled} onClick={() => {
                  setSelection({ id: module.id, enabled: !module.enabled });
                  setError(null);
                }}><span className="capability-switch-thumb" aria-hidden="true" /></button>
              </div>
            </div>
            {showAutonomy ? <AutonomySetting info={info} busy={busy} embedded /> : null}
            {showHerdr ? <details className="capability-inline-fold">
              <summary>终端目标：{info.terminalTarget ? `${info.terminalTarget.session} / ${info.terminalTarget.paneId}` : "未选择"}</summary>
              <HerdrTargetSetting key={JSON.stringify(info.terminalTarget ?? null)} info={info} busy={busy} embedded />
            </details> : null}
            {showComputer ? <ComputerConnectionSetting info={info} busy={busy} embedded /> : null}
          </div>
        </div>;
      })}
      {(() => {
        const mcp = info.capabilities?.mcp;
        const servers = mcp && mcp.state !== "unsupported_dynamic_registration" && Array.isArray(mcp.servers) ? mcp.servers : [];
        if (info.runtimeRecovery || servers.length > 0) {
          return <div className="capability-row capability-row-mcp"><McpStatusPanel info={info} /></div>;
        }
        return <div className="capability-row capability-row-mcp-empty">
          <div className="capability-row-head">
            <div className="capability-row-copy">
              <strong>静态 MCP 扩展</strong>
              <small>{mcp ? "未配置（由外部可信配置只读加载）" : "未就绪（暂未读到扩展状态）"}</small>
            </div>
          </div>
        </div>;
      })()}
    </>}</div>
  </section>;
}

type McpCapability = CapabilityStatus["mcp"];
type McpServerView = Extract<McpCapability, { servers: unknown }>["servers"][number];

export function describeMcpFailure(raw: string | undefined): string {
  if (!raw || !raw.trim()) return "启动或工具发现失败；请检查工作区外可信配置与服务进程。";
  if (/^MCP (?:initialize|tools\/list) RPC error:/i.test(raw) || /\bRPC error:/i.test(raw)) return "外部服务返回协议错误（已隐藏外部诊断原文）；请在本机独立检查该服务日志与凭据配置。";
  if (/^MCP (?:initialize|tools\/list) timed out\b/i.test(raw) || /\btimed out\b/i.test(raw)) return "连接或工具发现超时；请检查工作区外可信配置中的超时设置与服务响应。";
  if (/^(?:Unable to spawn MCP server|MCP server [A-Za-z0-9_-]+ process error:)/i.test(raw)) {
    if (/\bENOENT\b/i.test(raw)) return "未找到服务可执行文件；请核对工作区外可信配置中的命令路径。";
    if (/\b(?:EACCES|EPERM)\b/i.test(raw)) return "服务可执行文件缺少运行权限；请检查工作区外可信配置与文件权限。";
    return "服务进程启动失败；请检查工作区外可信配置中的命令与运行环境。";
  }
  if (/exited \(|connection closed|stream failed|transport write failed/i.test(raw)) return "服务进程已退出或连接中断；请检查外部服务运行状态与可信环境配置。";
  if (/JSON-RPC|jsonrpc|stdout frame exceeds|invalid (?:initialize|tools\/list) result|response missing result|duplicate nextCursor|duplicate tool names/i.test(raw)) {
    return "外部服务响应不符合 MCP 协议或工具定义无效；请检查该服务版本与输出格式。";
  }
  return "启动或工具发现失败（已隐藏外部诊断原文）；请检查工作区外可信配置与服务进程。";
}

function serverStatePresentation(server: McpServerView): { label: string; className: string; emptyToolsText: string } {
  if (!server.enabled || server.state === "disabled") return { label: "未启用", className: "capability-status", emptyToolsText: "未启用，未注册对话工具。" };
  if (server.state === "failed") return { label: "已启用 · 启动/发现失败", className: "capability-status mcp-status-failed", emptyToolsText: "启动或工具发现失败，未注册对话工具。" };
  if (server.state === "registered") return { label: "已启用 · 已注册", className: "capability-status enabled", emptyToolsText: "已注册对话工具。" };
  return { label: "已启用 · 未注册工具", className: "capability-status", emptyToolsText: "已启用，但未发现匹配白名单的可用工具。" };
}

export function McpStatusPanel({ info }: { info: AppInfo }) {
  const mcp = info.capabilities?.mcp;
  const unavailable = info.runtimeRecovery !== undefined;
  if (!mcp) {
    return <section className="setting-block" aria-label="静态 MCP 扩展">
      <div className="setting-head"><strong>静态 MCP 扩展</strong><span className="capability-status">未就绪</span></div>
      {unavailable ? <p className="error" role="status">连接未恢复。以下状态来自上次连接，不能当作当前生效状态。</p> : null}
      <p className="hint">暂时读不到扩展状态，请重新连接后再查看静态 MCP 扩展。</p>
    </section>;
  }
  const servers = mcp.state === "unsupported_dynamic_registration" ? [] : mcp.servers;
  const enabledCount = servers.filter((server) => server.enabled).length;
  const summaryLabel = servers.length === 0 ? "未配置" : enabledCount > 0 ? `只读 · 已启用 ${enabledCount}/${servers.length}` : "只读 · 全部未启用";
  return <section className="setting-block" aria-label="静态 MCP 扩展">
    <div className="setting-head"><strong>静态 MCP 扩展</strong><span className={`capability-status${enabledCount > 0 ? " enabled" : ""}`}>{summaryLabel}</span></div>
    {unavailable ? <p className="error" role="status">连接未恢复。以下状态来自上次连接，不能当作当前生效状态。</p> : null}
    {servers.length === 0 ? <>
      <p className="hint">当前未配置静态 MCP 扩展。如需接入本地 stdio MCP，请在工作区外的可信配置文件中静态声明；界面只读展示，不暴露密钥，也不提供动态添加或启用入口。</p>
      <small>其他应用安装的 MCP 不会自动继承；每次工具调用均须人工确认且不记忆。</small>
    </> : <>
      <p className="hint">仅按工作区外可信配置文件静态声明装配本地 stdio MCP，每次工具调用须逐次人工确认且不记忆；界面只读展示，不暴露密钥，不提供动态添加入口。</p>
      <div className="mcp-server-list" role="list" aria-label="已配置的静态 MCP Server">
        {servers.map((server) => {
          const presentation = serverStatePresentation(server);
          const showDiagnostic = server.state === "failed" || Boolean(server.error?.trim());
          return <div className="capability-row mcp-server-row" role="listitem" key={server.id}>
            <div>
              <div className="mcp-server-head"><code className="mcp-server-id">{server.id}</code><span className={presentation.className}>{presentation.label}</span></div>
              {server.registeredTools.length > 0
                ? <p className="mcp-server-tools">已注册工具（{server.registeredTools.length}）：{server.registeredTools.map((tool, index) => <Fragment key={tool}>{index > 0 ? "、" : ""}<code>{tool}</code></Fragment>)}</p>
                : <p className="hint">{presentation.emptyToolsText}</p>}
              {showDiagnostic ? <p className="error mcp-server-diagnostic" role="status">诊断：{describeMcpFailure(server.error)}</p> : null}
              {server.configuredAllowlist !== null ? <small>静态白名单：{server.configuredAllowlist.length > 0 ? server.configuredAllowlist.join("、") : "空（拒绝全部工具）"}</small> : null}
            </div>
          </div>;
        })}
      </div>
      <small>配置与工具注册不证明外部服务健康；修改配置需在工作区外可信配置文件中完成并重新加载。</small>
    </>}
  </section>;
}

export function DirectorySettings({ info, busy, embedded = false }: { info: AppInfo; busy: boolean; embedded?: boolean }) {
  const [directories, setDirectories] = useState<DirectoryAuthorization[]>(() => info.authorizedDirectories.map((item) => ({ ...item })));
  const [saving, setSaving] = useState(false);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canPick = typeof window !== "undefined" && typeof window.runloom.pickDirectory === "function";
  const locked = busy || saving || picking || !!info.runtimeRecovery || !info.configPath || typeof window === "undefined" || !window.runloom.setAuthorizedDirectories;
  const changed = JSON.stringify(directories) !== JSON.stringify(info.authorizedDirectories);
  const pickForRow = async (index: number | null) => {
    if (!canPick || locked) return;
    setPicking(true);
    setError(null);
    try {
      const currentPath = index !== null ? directories[index]?.path.trim() : "";
      const selected = await window.runloom.pickDirectory!({ title: "选择要授权的文件夹", ...(currentPath ? { defaultPath: currentPath } : {}) });
      if (!selected) return;
      if (index === null) setDirectories((current) => [...current, { path: selected, access: "read" }]);
      else setDirectories((current) => current.map((entry, position) => position === index ? { ...entry, path: selected } : entry));
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setPicking(false);
    }
  };
  const apply = async () => {
    setSaving(true);
    setError(null);
    try {
      await window.runloom.setAuthorizedDirectories!({ directories, expectedDirectories: info.authorizedDirectories });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };
  const content = <>
    <strong>持久目录授权</strong>
    <p className="hint">文件和沙箱命令仅可访问以下授权目录，保存后立即生效。</p>
    <SettingPaths label="已授权目录">
      {directories.length === 0 ? <p className="hint">未授权任何目录。</p> : null}
      {directories.map((item, index) => <div className="setting-path-row" key={index}>
        <input aria-label={`目录 ${index + 1} 路径`} placeholder="绝对目录路径" value={item.path} disabled={locked} onChange={(e) => setDirectories((current) => current.map((entry, position) => position === index ? { ...entry, path: e.target.value } : entry))} />
        {canPick ? <button type="button" className="btn-secondary" disabled={locked} aria-label={`浏览目录 ${index + 1}`} onClick={() => void pickForRow(index)}>浏览…</button> : null}
        <select aria-label={`目录 ${index + 1} 权限`} value={item.access} disabled={locked} onChange={(e) => {
          const access = e.target.value === "read" ? "read" : "readwrite";
          setDirectories((current) => current.map((entry, position) => position === index ? { ...entry, access } : entry));
        }}><option value="read">读</option><option value="readwrite">读写</option></select>
        <button type="button" className="btn-danger" disabled={locked} aria-label={`删除目录 ${index + 1}`} onClick={() => setDirectories((current) => current.filter((_, position) => position !== index))}>删除</button>
      </div>)}
    </SettingPaths>
    <SettingSaveBar
      changed={changed} unsaved="有未保存的目录更改。" error={error}
      secondary={<>{canPick ? <button type="button" className="btn-secondary" disabled={locked} onClick={() => void pickForRow(null)}>{picking ? "选择中…" : "选择文件夹…"}</button> : null}<button type="button" className="btn-secondary" disabled={locked} onClick={() => setDirectories((current) => [...current, { path: "", access: "read" }])}>手动添加路径</button></>}
      save={{ label: saving ? "正在应用…" : "保存目录授权", disabled: locked || !changed, onSave: () => void apply() }}
    />
  </>;
  return embedded
    ? <div className="workspace-sub-block" role="group" aria-label="持久目录授权">{content}</div>
    : <section className="setting-block" aria-label="持久目录授权">{content}</section>;
}

export function AutonomySetting({ info, busy, embedded = false }: { info: AppInfo; busy: boolean; embedded?: boolean }) {
  const [confirming, setConfirming] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!info.autonomy || typeof window === "undefined" || !window.runloom.setAutonomyEnabled) return null;
  const enabled = info.autonomy.enabled;
  const locked = busy || saving || !!info.runtimeRecovery || !info.autonomy.directory;
  const content = <>
    <div className="setting-head">
      <strong>本机自主执行 · {enabled ? "已开启" : "已关闭"}</strong>
      {!confirming ? <button type="button" className={enabled ? "btn-danger" : "btn-secondary"} disabled={locked} onClick={() => {
        setConfirming(true);
        setError(null);
      }}>{enabled ? "关闭自主执行" : "开启自主执行"}</button> : null}
    </div>
    <p className="hint">桌面对话与任务可在 Seatbelt 沙箱内连续操作授权目录。</p>
    <small>当前工作区：{info.autonomy.directory ?? "未选择"}</small>
    {confirming ? <div className="capability-confirm" role="group" aria-label="确认自主执行变更">
      <strong>{enabled ? "关闭本机自主执行？" : "信任此工作区并开启本机自主执行？"}</strong>
      <p>Seatbelt 默认断网，仅读写授权目录和私密临时目录可写，运行时依赖只读，敏感路径不可访问。后端不可用会拒绝执行。需要联网或不支持的命令，请关闭自主执行，改用按工作目录批准一次后沿用的 host Shell。</p>
      <p>授权重启后仍有效，直到关闭。仅空闲时可更改；执行中可先停止。Telegram 和后台任务不继承此授权，其他工具保留原权限。</p>
      <p>开启后每轮最多 128 步、30 分钟，单条命令最长 10 分钟。未启用的工具不会自动开启。</p>
      <div className="actions">
        <button type="button" className="btn-primary" disabled={locked} onClick={() => {
          setSaving(true);
          setError(null);
          void window.runloom.setAutonomyEnabled!({ enabled: !enabled, expectedEnabled: enabled })
            .then(() => setConfirming(false))
            .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)))
            .finally(() => setSaving(false));
        }}>{saving ? "正在应用…" : enabled ? "关闭并恢复按目录确认" : "信任并开启"}</button>
        <button type="button" className="btn-secondary" disabled={saving} onClick={() => setConfirming(false)}>取消</button>
      </div>
    </div> : null}
    {busy ? <p className="hint">执行结束或停止后才能更改授权。</p> : null}
    {error ? <p role="alert" className="error">{error}</p> : null}
  </>;
  return embedded
    ? <div className="capability-inline-sub" role="group" aria-label="本机自主执行">{content}</div>
    : <section className="setting-block" aria-label="本机自主执行">{content}</section>;
}

export function ProjectSelection({ info, busy, embedded = false }: { info: AppInfo; busy: boolean; embedded?: boolean }) {
  const [directory, setDirectory] = useState(info.project?.directory ?? "");
  const [saving, setSaving] = useState(false);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canPick = typeof window !== "undefined" && typeof window.runloom.pickDirectory === "function";
  const locked = busy || saving || picking || !!info.runtimeRecovery || typeof window === "undefined" || !window.runloom.selectProject;
  const changed = directory.trim() !== (info.project?.directory ?? "");
  const content = <>
    <strong>当前项目</strong>
    <p className="setting-status">{info.project ? `${info.project.name} · ${info.project.directory}` : "无项目"}</p>
    <p className="hint">切换当前工作项目目录；文件读写范围仍以「持久目录授权」为准。</p>
    <SettingPaths>
      <div className="setting-path-row">
        <input aria-label="项目目录" placeholder="绝对目录路径，留空表示无项目" value={directory} disabled={locked} onChange={(e) => setDirectory(e.target.value)} />
        {canPick ? <button type="button" className="btn-secondary" disabled={locked} onClick={() => {
          if (!canPick || locked) return;
          setPicking(true);
          setError(null);
          void window.runloom.pickDirectory!({ title: "选择项目文件夹", ...(directory.trim() ? { defaultPath: directory.trim() } : {}) })
            .then((selected) => { if (selected) setDirectory(selected); })
            .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)))
            .finally(() => setPicking(false));
        }}>{picking ? "选择中…" : "选择文件夹…"}</button> : null}
      </div>
    </SettingPaths>
    <SettingSaveBar changed={changed} unsaved="有未保存的项目更改。" error={error} save={{
      label: saving ? "正在切换…" : "选择项目", disabled: locked || !changed,
      onSave: () => {
        setSaving(true);
        setError(null);
        void window.runloom.selectProject!(directory.trim() || null)
          .catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)))
          .finally(() => setSaving(false));
      },
    }} />
  </>;
  return embedded
    ? <div className="workspace-sub-block" role="group" aria-label="当前项目">{content}</div>
    : <section className="setting-block" aria-label="当前项目">{content}</section>;
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const finiteNonNegative = (value: unknown): number | null =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
const nonNegativeInt = (value: unknown): number | null => {
  const n = finiteNonNegative(value);
  return n !== null ? Math.floor(n) : null;
};

const SEGMENT_PART_LABELS: Record<string, string> = {
  tools: "工具定义",
  system: "系统提示",
  user: "用户消息",
  assistant: "助手消息",
  tool: "工具结果",
};

function changedSegmentLabel(rawKey: string): string {
  const matched = /^(\d+):([a-zA-Z0-9_-]+)$/.exec(rawKey);
  if (matched) {
    const index = Number(matched[1]);
    const partKey = matched[2]!.toLowerCase();
    const partLabel = Object.hasOwn(SEGMENT_PART_LABELS, partKey) ? SEGMENT_PART_LABELS[partKey]! : "其他片段";
    return Number.isFinite(index) ? `${partLabel}（第 ${index + 1} 段）` : partLabel;
  }
  const partKey = rawKey.toLowerCase();
  return Object.hasOwn(SEGMENT_PART_LABELS, partKey) ? SEGMENT_PART_LABELS[partKey]! : "其他片段";
}

function formatLatencyMs(ms: number): string {
  return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`;
}

function formatLatencyPair(raw: unknown): string {
  if (!isPlainObject(raw)) return "暂无数据";
  const p50 = finiteNonNegative(raw.p50);
  const p95 = finiteNonNegative(raw.p95);
  if (p50 === null && p95 === null) return "暂无数据";
  return `P50 ${p50 !== null ? formatLatencyMs(p50) : "—"} / P95 ${p95 !== null ? formatLatencyMs(p95) : "—"}`;
}

export function ModelCallLogSummarySection({ summary }: { summary: ContextDiagnostics["modelCallLogSummary"] | null | undefined }) {
  if (!isPlainObject(summary)) {
    return <section className="context-call-summary" aria-label="近 30 天模型调用统计">
      <h3>近 30 天模型调用统计</h3>
      <p className="hint">暂无近 30 天调用记录。</p>
    </section>;
  }
  const rawDays = nonNegativeInt(summary.windowDays);
  const windowDays = rawDays !== null && rawDays > 0 ? rawDays : 30;
  const totalCalls = nonNegativeInt(summary.totalCalls);
  if (totalCalls === null) {
    return <section className="context-call-summary" aria-label={`近 ${windowDays} 天模型调用统计`}>
      <h3>近 {windowDays} 天模型调用统计</h3>
      <p className="hint">调用统计格式异常，暂无法展示。</p>
    </section>;
  }
  const completedCalls = nonNegativeInt(summary.completedCalls);
  const failedCalls = nonNegativeInt(summary.failedCalls);
  const cancelledCalls = nonNegativeInt(summary.cancelledCalls);
  const ratio = finiteNonNegative(summary.cacheHitRatio);
  const cacheLabel = ratio !== null && ratio <= 1 ? `${(ratio * 100).toFixed(1)}%` : "暂无供应商缓存计数";
  const comparisons = nonNegativeInt(summary.prefixComparisons);
  const matches = nonNegativeInt(summary.fullPrefixMatches);
  const prefixLabel = comparisons !== null && comparisons > 0 && matches !== null
    ? `${Math.min(matches, comparisons)} / ${comparisons} 次完全一致（${((Math.min(matches, comparisons) / comparisons) * 100).toFixed(1)}%）`
    : "暂无前缀对比记录";
  const topSegments = isPlainObject(summary.firstChangedSegmentCounts)
    ? Object.entries(summary.firstChangedSegmentCounts)
      .map(([key, count]) => ({ label: changedSegmentLabel(key), count: nonNegativeInt(count) }))
      .filter((item): item is { label: string; count: number } => item.count !== null && item.count > 0)
      .sort((a, b) => b.count - a.count)
      .slice(0, 3)
    : [];
  const corruptLines = nonNegativeInt(summary.corruptLines) ?? 0;
  const corruptFiles = nonNegativeInt(summary.corruptFiles) ?? 0;
  const corruptParts = [
    corruptFiles > 0 ? `${corruptFiles} 个异常文件` : null,
    corruptLines > 0 ? `${corruptLines} 条损坏调用记录` : null,
  ].filter((part): part is string => part !== null);
  const breakdownParts = [
    completedCalls !== null && completedCalls > 0 ? `完成 ${completedCalls}` : null,
    failedCalls !== null && failedCalls > 0 ? `失败 ${failedCalls}` : null,
    cancelledCalls !== null && cancelledCalls > 0 ? `取消 ${cancelledCalls}` : null,
  ].filter((part): part is string => part !== null);

  return <section className="context-call-summary" aria-label={`近 ${windowDays} 天模型调用统计`}>
    <h3>近 {windowDays} 天模型调用统计</h3>
    {corruptParts.length > 0 ? <p className="error context-corrupt-warning" role="status">
      检测到 {corruptParts.join("、")}，统计可能不完整。
    </p> : null}
    {totalCalls === 0 ? <p className="hint">近 {windowDays} 天暂无模型调用记录。</p> : <dl className="session-facts context-budget context-call-metrics">
      <dt>调用次数</dt><dd>{totalCalls.toLocaleString()} 次{breakdownParts.length > 0 ? `（${breakdownParts.join(" · ")}）` : ""}</dd>
      <dt>缓存命中率</dt><dd>{cacheLabel}</dd>
      <dt>前缀稳定性</dt><dd>{prefixLabel}</dd>
      {topSegments.length > 0 ? <><dt>常见变动段</dt><dd>{topSegments.map((item) => `${item.label} ${item.count} 次`).join("、")}</dd></> : null}
      <dt>首输出延迟</dt><dd>{formatLatencyPair(summary.firstOutputMs)}</dd>
      <dt>首可见文本</dt><dd>{formatLatencyPair(summary.firstVisibleTextMs)}</dd>
    </dl>}
  </section>;
}

export function ContextPanel({ refreshToken, initialError = null }: { controllerIdle: boolean; refreshToken: number; initialError?: string | null }) {
  const [state, dispatch] = useReducer(contextPanelReducer, initialContextPanel);
  const [commandError] = useState<string | null>(initialError ? contextErrorText({ message: initialError }) : null);
  const sequence = useRef(0);
  const refresh = useCallback(async () => {
    const request = ++sequence.current;
    dispatch({ type: "start", request });
    try {
      dispatch({ type: "result", request, result: await window.runloom.getContextDiagnostics() });
    } catch (cause: unknown) {
      dispatch({ type: "result", request, result: { ok: false, error: { code: "IPC_FAILED", message: String(cause) } } });
    }
  }, []);
  useEffect(() => { void refresh(); }, [refresh, refreshToken]);
  const value = state.value;
  const latest = value?.latestValidCompaction;
  const preparation = value?.lastPreparation;
  const overview = value ? contextOverview(value) : null;
  return <section className="context-page">
    <div className="context-status-head"><h2>{state.error ? "对话状态暂时不可用" : overview?.title ?? "正在读取对话状态…"}</h2><button type="button" className="btn-secondary" disabled={state.loading} onClick={() => void refresh()}>刷新状态</button></div>
    {state.error ? <div className="error">读取失败：{state.error}{value ? "（以下为上次成功读取，可能已过时）" : ""}</div> : null}
    {overview ? <p className="context-explanation">{overview.description}</p> : null}
    {preparation?.error ? <div className="error" role="alert">{contextErrorText(preparation.error)}</div> : null}
    {value?.enabled && preparation?.estimatedInputTokens != null && preparation.outcome !== "failed" ? <div className="context-usage">
      <span>上次发送前的输入估算 · {contextUsageLabel(value)}</span><strong>{preparation.estimatedInputTokens.toLocaleString()} / {contextInputBudget(value.budget).toLocaleString()} tokens</strong>
      <p className="hint">包含提示词、工具、记忆和对话。这是估算，不是当前实时用量；回复与安全余量另行预留。</p>
    </div> : null}
    {value ? <div className="context-history-note">{latest ? `最近保存的上下文摘要：${new Date(latest.createdAt).toLocaleString()}。历史记录不代表这轮已经使用。` : "这段对话还没有生成上下文摘要。"}</div> : null}
    {commandError ? <div className="error" role="alert">{commandError}</div> : null}
    {value ? <>
      {!value.enabled ? <p className="hint">完整原文保留；本配置未启用摘要压缩。</p> : null}
      <ModelCallLogSummarySection summary={value.modelCallLogSummary} />
      <details><summary>压缩预算与最近准备详情</summary>
        <div className="home-body">
          <dl className="session-facts context-budget">
            <dt>窗口</dt><dd>{value.budget.contextWindowTokens.toLocaleString()} tokens</dd>
            <dt>输入上限</dt><dd>{contextInputBudget(value.budget).toLocaleString()} tokens</dd>
            <dt>输出预留</dt><dd>{value.budget.maxOutputTokens.toLocaleString()} tokens</dd>
            <dt>安全余量</dt><dd>{value.budget.safetyMarginTokens.toLocaleString()} tokens</dd>
            <dt>保留近期</dt><dd>{value.budget.keepRecentTokens.toLocaleString()} tokens</dd>
            <dt>正常触发</dt><dd>{contextBudgetThresholds(value.budget).triggerTokens.toLocaleString()} tokens</dd>
            <dt>摘要分块</dt><dd>{(value.budget.summaryInputChunkTokens ?? value.budget.keepRecentTokens).toLocaleString()} tokens · 摘要输出上限 {value.budget.summaryMaxOutputTokens.toLocaleString()}</dd>
            <dt>预测增长预留</dt><dd>{contextBudgetThresholds(value.budget).predictedGrowthTokens.toLocaleString()} tokens</dd>
            <dt>估算方式</dt><dd>{value.estimatorVersion}</dd>
          </dl>
          {latest ? <>
            <div>最近有效上下文摘要</div>
            <div className="hint">{latest.createdAt} · {latest.modelId}</div>
            <div>保留边界：从第 {latest.firstKeptMessageIndex + 1} 条消息开始保留原文</div>
            <div>估算输入 {latest.metrics.estimatedInputBefore} → {latest.metrics.estimatedInputAfter} tokens</div>
            <div>耗时 {latest.metrics.durationMs} ms · 尝试 {latest.metrics.attempts} 次</div>
            <div>实际模型用量：{latest.metrics.usage ? `输入 ${latest.metrics.usage.inputTokens ?? "未报告"} · 输出 ${latest.metrics.usage.outputTokens ?? "未报告"} · 总计 ${latest.metrics.usage.totalTokens ?? "未报告"}` : "未报告"}</div>
            <div className="hint">历史有效记录不等于本进程已使用，也不证明工具成功或当前磁盘事实。</div>
          </> : <div>没有有效压缩记录</div>}
          {preparation ? <>
            <div>本进程最近准备：{preparationLabel(preparation.outcome)}</div>
            <div className="hint">{preparation.at} · 记录 {preparation.compactionId ?? "无"} · 估算输入 {preparation.estimatedInputTokens ?? "未报告"}</div>
            {preparation.error ? <div className="error">{contextErrorText(preparation.error)}</div> : null}
          </> : <div className="hint">本进程尚无上下文准备结果（重启不会沿用上一进程的结果）。</div>}
        </div>
      </details>
    </> : <p className="muted" role="status">{state.loading ? "正在读取…" : "上下文诊断不可用"}</p>}
  </section>;
}

export function residentServiceLabel(state: ResidentServiceState | null): string {
  if (!state) return "尚未查询";
  if (!state.ok) return "状态未确认";
  if (!state.registered) return "未启用 · 退出桌面会结束助手";
  if (!state.compatible) return "配置不匹配 · 请处理后再使用";
  return state.running ? "常驻进程运行中" : "已注册 · 当前进程未运行";
}

export function ResidentServicePanel({ status, busy, refresh, setEnabled }: {
  status: ResidentServiceState | null; busy: boolean;
  refresh: () => Promise<ResidentServiceState>; setEnabled: (enabled: boolean) => Promise<ResidentServiceState>;
}) {
  const [working, setWorking] = useState(false);
  const [preview, setPreview] = useState<boolean | null>(null);
  const [notice, setNotice] = useState("");
  const inFlight = useRef(false);
  const act = async (enabled?: boolean) => {
    if (inFlight.current || (enabled !== undefined && busy)) return;
    inFlight.current = true;
    setWorking(true);
    setNotice("");
    try {
      const result = enabled === undefined ? await refresh() : await setEnabled(enabled);
      setNotice(result.ok
        ? enabled === undefined ? "状态已刷新。" : enabled ? "已请求启用；进程状态与助手连接就绪分别核对。" : "常驻助手已停止。任务、对话和记忆保留；独立后台提醒不受影响。"
        : result.message ?? "操作未确认，请刷新状态。");
      if (result.ok) setPreview(null);
    } catch {
      setNotice("操作结果未确认，请刷新状态；不会自动重试。");
    } finally {
      inFlight.current = false;
      setWorking(false);
    }
  };
  const registered = status?.ok === true && status.registered;
  return <section className="card" aria-label="退出桌面后继续工作">
    <div className="card-head"><span>常驻助手</span><button type="button" className="btn-secondary" disabled={working} onClick={() => void act()}>刷新状态</button></div>
    <p role="status">{residentServiceLabel(status)}</p>
    {status?.message ? <><p className="hint">{status.ok && !status.compatible ? "运行配置尚未就绪，请查看配置诊断。" : "请查看配置诊断，核对当前状态。"}</p><details className="capability-technical"><summary>配置诊断</summary><p className="hint">{status.message}</p></details></> : null}
    <p className="hint">退出桌面窗口后继续在后台处理对话与 Telegram 连接。</p>
    <details className="capability-technical"><summary>运行条件</summary><p className="hint">Mac 需保持运行与联网。工具按当前入口的授权执行；切换或停止前请先结束番茄钟，不会自动结束或转移计时。不保证崩溃后计时恢复或睡眠期间准点提醒。与上方后台提醒服务分别控制。</p></details>
    <div className="memory-actions">
      <button type="button" className="btn-secondary" disabled={busy || working || status?.ok !== true || registered || !status.compatible} onClick={() => setPreview(true)}>启用常驻助手…</button>
      <button type="button" className="btn-danger" disabled={busy || working || !registered} onClick={() => setPreview(false)}>停止常驻助手…</button>
    </div>
    {busy ? <p className="hint">请先结束当前执行、确认或整理，再切换常驻模式。</p> : null}
    {preview !== null ? <div className="memory-setup-preview" role="group" aria-label="常驻助手授权预览">
      <strong>{preview ? "启用当前工作区的常驻助手" : "停止当前工作区的常驻助手"}</strong>
      <p>{preview ? "请先结束当前番茄钟。允许助手退出桌面后继续运行，并由 macOS 登录服务启动。已有模型、工具权限和预算保持不变，网络与模型使用可能产生费用。不会自动注册 Telegram 或更改后台提醒服务。" : "请先结束当前番茄钟和执行，再停止常驻助手；不会替你结束计时。停止成功后界面恢复桌面内运行。未知副作用不会自动重做，任务、历史、记忆和独立后台安排不会删除。"}</p>
      <div className="actions"><button type="button" className="btn-primary" disabled={busy || working} onClick={() => void act(preview)}>确认{preview ? "启用" : "停止"}</button><button type="button" className="btn-secondary" disabled={working} onClick={() => setPreview(null)}>取消</button></div>
    </div> : null}
    {notice ? <p role="status">{notice}</p> : null}
  </section>;
}

export function backgroundServiceLabel(worker: RssWorkerResponse | null): string {
  if (!worker) return "正在查询…";
  if (!worker.ok) return "状态不可用；请刷新或查看配置诊断，暂不能依赖提醒";
  if (worker.setupReady === false) return "后台服务配置未就绪；请查看配置诊断，暂不能依赖提醒";
  if (!worker.registered) return "未启用；关窗口后不会执行提醒";
  if (!worker.running) return "已注册，但当前未报告运行进程；暂不能依赖提醒";
  if (worker.notifyEnabled !== true) return "进程运行中，但未确认通知配置";
  return worker.notificationRoutingEnabled !== true ? "进程运行中，但未配置点击通知打开结果" : "后台服务运行中；已配置系统通知和结果跳转";
}

export const backgroundActionAllowed = (action: "test" | "enable" | "disable", enabled: boolean, busy: boolean, working: boolean): boolean =>
  !busy && !working && (action !== "enable" || enabled);

export function notificationPermissionLabel(status: NotificationReadinessStatus | null): string {
  if (!status) return "正在查询…";
  if (!status.helperConfigured) return "Serika 通知未就绪";
  switch (status.authorization) {
    case "authorized": return "系统已允许通知";
    case "not_requested": return "尚未申请；请发送一次测试通知";
    case "denied": return "系统已拒绝；请在系统设置中允许通知";
    case "unknown": return "权限状态未确认";
  }
}

export function SettingsNotifications({ enabled, busy }: { enabled: boolean; busy: boolean }) {
  const [worker, setWorker] = useState<RssWorkerResponse | null>(null);
  const [permission, setPermission] = useState<NotificationReadinessStatus | null>(null);
  const [resident, setResident] = useState<ResidentServiceState | null>(null);
  const [working, setWorking] = useState(false);
  const [workerPreview, setWorkerPreview] = useState<boolean | null>(null);
  const [residentPreview, setResidentPreview] = useState<boolean | null>(null);
  const [notice, setNotice] = useState("");
  const generation = useRef(0);
  const residentAvailable = typeof window !== "undefined" && !!window.runloom.residentStatus && !!window.runloom.setResidentEnabled;

  const refresh = async () => {
    if (typeof window === "undefined") return;
    const request = ++generation.current;
    const [service, notifications, res] = await Promise.all([
      window.runloom.rssWorkerStatus
        ? window.runloom.rssWorkerStatus().catch(() => ({ ok: false as const, message: "后台服务查询失败，不代表服务不存在。" }))
        : Promise.resolve(null),
      window.runloom.notificationStatus
        ? window.runloom.notificationStatus().catch(() => ({ helperConfigured: false, authorization: "unknown" as const, message: "通知状态查询失败。" }))
        : Promise.resolve(null),
      residentAvailable
        ? window.runloom.residentStatus!().catch(() => ({ ok: false as const, registered: false, running: false, compatible: false, label: "", message: "常驻状态查询失败。" }))
        : Promise.resolve(null),
    ]);
    if (request !== generation.current) return;
    setWorker(service);
    setPermission(notifications);
    setResident(res);
  };
  useEffect(() => {
    void refresh();
    return () => { generation.current += 1; };
  }, [residentAvailable]);

  const actWorker = async (action: "test" | "enable" | "disable") => {
    if (!backgroundActionAllowed(action, enabled, busy, working)) return;
    setWorking(true);
    setNotice("");
    try {
      if (action === "test") {
        setNotice((await window.runloom.testNotification()).message);
      } else {
        const result = await window.runloom.setRssWorkerEnabled(action === "enable");
        setNotice(result.ok ? (action === "enable" ? "已请求启用；以刷新后的后台状态为准。" : "后台服务已停用，已有结果保留。") : result.message);
      }
      setWorkerPreview(null);
      await refresh();
    } catch {
      setNotice("操作结果未确认，请刷新状态；不会自动重试或重建服务。");
    } finally {
      setWorking(false);
    }
  };

  const actResident = async (target: boolean) => {
    if (!residentAvailable || busy || working) return;
    setWorking(true);
    setNotice("");
    try {
      const result = await window.runloom.setResidentEnabled!(target);
      setResident(result);
      setNotice(result.ok
        ? target ? "已请求启用；进程状态与助手连接就绪分别核对。" : "常驻助手已停止。任务、对话和记忆保留；独立后台提醒不受影响。"
        : result.message ?? "操作未确认，请刷新状态。");
      if (result.ok) setResidentPreview(null);
    } catch {
      setNotice("操作结果未确认，请刷新状态；不会自动重试。");
    } finally {
      setWorking(false);
    }
  };

  const residentRegistered = resident?.ok === true && resident.registered;
  return <section className="setting-block background-services-card" aria-label="后台与通知">
    <div className="setting-head">
      <strong>后台与通知</strong>
      <button type="button" className="btn-secondary" disabled={working} onClick={() => void refresh()}>刷新状态</button>
    </div>
    <div className="service-rows">
      <div className="service-row">
        <div className="service-row-main">
          <div className="service-row-copy">
            <strong>系统通知</strong>
            <small role="status">{notificationPermissionLabel(permission)}</small>
            {permission && permission.authorization !== "authorized" ? <small>{permission.helperConfigured ? "可在 macOS 通知设置中核对权限" : "通知组件尚未就绪"}</small> : null}
          </div>
          <div className="memory-actions">
            <button type="button" className="btn-secondary" disabled={busy || working || permission?.helperConfigured !== true} onClick={() => void actWorker("test")}>{working ? "正在处理…" : "发送测试通知"}</button>
            <NotificationSettingsButton />
          </div>
        </div>
      </div>
      <div className="service-row">
        <div className="service-row-main">
          <div className="service-row-copy">
            <strong>后台到期提醒</strong>
            <small role="status">{backgroundServiceLabel(worker)}</small>
            {worker?.ok && worker.setupReady === false ? <small className="error">配置与当前应用不匹配，请先停用再重新启用。</small> : null}
            {!enabled ? <small>定时任务模块已关闭，已注册服务仍可停用。</small> : null}
          </div>
          <div className="memory-actions">
            {worker?.ok === true && worker.registered
              ? <button type="button" className="btn-danger" disabled={busy || working} onClick={() => {
                setResidentPreview(null);
                setWorkerPreview(false);
              }}>停用</button>
              : <button type="button" className="btn-secondary" disabled={busy || working || !enabled || worker?.ok !== true} onClick={() => {
                setResidentPreview(null);
                setWorkerPreview(true);
              }}>启用…</button>}
          </div>
        </div>
        {workerPreview !== null ? <div className="memory-setup-preview" role="group" aria-label="后台提醒授权预览">
          <strong>{workerPreview ? "启用当前工作区的独立后台服务" : "停用当前工作区的后台服务"}</strong>
          <p>{workerPreview ? "允许它在关窗口或退出应用后处理当前工作区的到期任务并提交系统通知；已绑定的 RSS 和已配置的只读 Todoist 任务可能请求网络与模型、产生费用。不获得 Shell 或文件写入权限。" : "停止当前工作区的提醒、日报和 RSS 后台执行；已有结果不删除。"}</p>
          <div className="actions"><button type="button" className="btn-primary" disabled={busy || working} onClick={() => void actWorker(workerPreview ? "enable" : "disable")}>确认{workerPreview ? "启用" : "停用"}</button><button type="button" className="btn-secondary" disabled={working} onClick={() => setWorkerPreview(null)}>取消</button></div>
        </div> : null}
      </div>
      <div className="service-row">
        <div className="service-row-main">
          <div className="service-row-copy">
            <strong>常驻助手</strong>
            <small role="status">{residentAvailable ? residentServiceLabel(resident) : "退出桌面后继续工作未配置"}</small>
            {resident?.message && (!resident.ok || !resident.compatible) ? <small>{resident.message}</small> : null}
          </div>
          {residentAvailable ? <div className="memory-actions">
            {residentRegistered
              ? <button type="button" className="btn-danger" disabled={busy || working} onClick={() => {
                setWorkerPreview(null);
                setResidentPreview(false);
              }}>停止</button>
              : <button type="button" className="btn-secondary" disabled={busy || working || resident?.ok !== true || !resident.compatible} onClick={() => {
                setWorkerPreview(null);
                setResidentPreview(true);
              }}>启用…</button>}
          </div> : null}
        </div>
        {residentPreview !== null ? <div className="memory-setup-preview" role="group" aria-label="常驻助手授权预览">
          <strong>{residentPreview ? "启用当前工作区的常驻助手" : "停止当前工作区的常驻助手"}</strong>
          <p>{residentPreview ? "请先结束当前番茄钟。允许助手退出桌面后继续运行，并由 macOS 登录服务启动。已有模型、工具权限和预算保持不变，网络与模型使用可能产生费用。不会自动注册 Telegram 或更改后台提醒服务。" : "请先结束当前番茄钟和执行，再停止常驻助手；不会替你结束计时。停止成功后界面恢复桌面内运行。未知副作用不会自动重做，任务、历史、记忆和独立后台安排不会删除。"}</p>
          <div className="actions"><button type="button" className="btn-primary" disabled={busy || working} onClick={() => void actResident(residentPreview)}>确认{residentPreview ? "启用" : "停止"}</button><button type="button" className="btn-secondary" disabled={working} onClick={() => setResidentPreview(null)}>取消</button></div>
        </div> : null}
      </div>
    </div>
    {notice ? <p className="hint" role="status">{notice}</p> : null}
  </section>;
}

declare const __SERIKA_BUILD__: DesktopBuildManifest | undefined;
const rendererBuild = typeof __SERIKA_BUILD__ === "undefined" ? null : __SERIKA_BUILD__ ?? null;
const formatRevision = (value: SourceRevision): string => value.revision ? `${value.revision.slice(0, 12)}${value.dirty ? "（含未提交修改）" : ""}` : "未记录";

export function BuildIdentityPanel({ info, worker: initialWorker = null }: { info: AppBuildInfo | undefined; worker?: RssWorkerResponse | null }) {
  const [current, setCurrent] = useState(info);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [worker, setWorker] = useState(initialWorker);
  useEffect(() => { setCurrent(info); }, [info]);
  useEffect(() => {
    let active = true;
    void window.runloom.rssWorkerStatus()
      .then((value) => { if (active) setWorker(value); })
      .catch(() => { if (active) setWorker({ ok: false, message: "后台版本状态不可读取，不能确认已加载新码。" }); });
    return () => { active = false; };
  }, [info]);
  const check = async () => {
    setChecking(true);
    setError(null);
    try {
      const [next, service] = await Promise.all([window.runloom.info(), window.runloom.rssWorkerStatus()]);
      setCurrent(next.build);
      setWorker(service);
    } catch {
      setError("版本核对失败，仍显示上次已加载信息。");
    } finally {
      setChecking(false);
    }
  };
  if (!current) {
    return <section className="setting-block build-identity" aria-label="当前版本">
      <div className="setting-head"><strong><SerikaMark size={18} />Serika</strong></div>
      <p className="hint">当前入口未提供构建标识，不能确认版本。</p>
    </section>;
  }
  const status = buildStatus(current, rendererBuild);
  const background = worker?.ok === true ? workerBuildStatus(worker, rendererBuild ?? current.loaded)
    : worker?.ok === false ? { warning: true, text: `后台版本状态不可用：${worker.message.trimEnd().replace(/[。.]+$/, "")}。不能确认已加载新码；不会自动停止服务。` } : null;
  const hasWarning = status.warning || background?.warning === true;
  const workerSummary = worker?.ok === true ? (worker.running ? " · 后台提醒运行中" : " · 后台提醒未运行") : "";
  return <section className="setting-block build-identity" aria-label="当前版本">
    <div className="setting-head">
      <strong><SerikaMark size={18} />{current.loaded ? `Serika ${current.loaded.version}` : "Serika"}{hasWarning ? " · 需要核对" : ""}</strong>
      <button type="button" className="btn-secondary" disabled={checking} onClick={() => void check()}>{checking ? "正在核对…" : "核对构建"}</button>
    </div>
    {!hasWarning ? <p className="hint" role="status">{status.text.replace(/。$/, "")}{workerSummary}。</p> : <>
      <p className={status.warning ? "error" : "hint"} role="status">{status.text}</p>
      {background?.warning ? <p className="error" role="status">{background.text}</p> : null}
    </>}
    {current.loaded || (background && !background.warning) ? <details className="capability-technical"><summary>技术详情</summary>
      {current.loaded ? <dl className="session-facts">
        <dt>{current.host === "resident" ? "已加载常驻助手" : "已加载主进程"}</dt><dd>{current.loaded.version} · <code>{current.loaded.id}</code></dd>
        <dt>构建时间</dt><dd>{current.loaded.builtAt}</dd>
        <dt>桌面源码</dt><dd><code>{formatRevision(current.loaded.frontendSource)}</code></dd>
        <dt>构建时后端源码参考</dt><dd><code>{formatRevision(current.loaded.backendSource)}</code>（不是已编译证明）</dd>
        <dt>已加载页面</dt><dd><code>{rendererBuild?.id ?? "未标记"}</code></dd>
        <dt>启动时后端产物</dt><dd><code>{current.backendDistAtStartup?.slice(0, 16) ?? "未读取"}</code></dd>
        {current.diskBuild === "different" ? <><dt>磁盘桌面构建</dt><dd><code>{current.diskBuildId}</code>（上方始终显示已加载版本）</dd></> : null}
      </dl> : null}
      {background && !background.warning ? <p className="hint">{background.text}</p> : null}
    </details> : null}
    {error ? <p className="error" role="alert">{error}</p> : null}
  </section>;
}

export function BackupPanel({ busy }: { busy: boolean }) {
  const [working, setWorking] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<RestorePreview | null>(null);
  const [restored, setRestored] = useState<RestoreResult | null>(null);
  const [originalWorkspace, setOriginalWorkspace] = useState<string | null>(null);
  const [activatePreview, setActivatePreview] = useState<"activate" | "return" | null>(null);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const readWorkspace = async () => {
    try {
      const info = await window.runloom.info();
      setOriginalWorkspace(info.recoveryWorkspace?.originalWorkspace ?? null);
      setWorkspaceError(null);
    } catch {
      setWorkspaceError("工作区状态读取失败，无法确认当前是否恢复工作区；「返回原工作区」暂时不可用。");
    }
  };
  useEffect(() => { void readWorkspace(); }, []);
  const perform = async (action: "backup" | "preview" | "restore" | "activate" | "return") => {
    if (busy || working) return;
    setWorking(true);
    setError(null);
    setMessage(null);
    try {
      if (action === "preview") {
        if (!window.runloom.previewRestoreData) throw new Error("请重启应用加载恢复预览入口");
        const next = await window.runloom.previewRestoreData();
        if (next) {
          setPreview(next);
          setRestored(null);
          setActivatePreview(null);
        }
      } else if (action === "activate" || action === "return") {
        if (!window.runloom.activateRestoreData) throw new Error("恢复接回入口尚未加载，请重启");
        const service = await window.runloom.residentStatus?.();
        if (service && !service.ok) throw new Error(service.message ?? "常驻状态未确认，未切换");
        if (service?.registered) {
          const stopped = await window.runloom.setResidentEnabled!(false);
          if (!stopped.ok || stopped.registered) throw new Error(stopped.message ?? "常驻助手尚未停止，未切换");
        }
        await window.runloom.activateRestoreData(action === "return" ? null : preview!.id);
      } else {
        const result = action === "restore" ? await window.runloom.restoreData(preview!.id) : await window.runloom.backupData();
        if (result) {
          if (action === "restore") setRestored(result as RestoreResult);
          setMessage(`${action === "restore" ? "恢复副本已保存，原数据未覆盖、旧任务未启动" : "备份已保存"}：${result.path}（${result.threads} 个对话，${result.files} 个数据文件）`);
        }
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "操作失败，未确认备份或恢复成功");
    } finally {
      setWorking(false);
    }
  };
  return <section className="setting-block" aria-label="数据备份与恢复">
    <strong>数据备份与恢复</strong>
    <p className="hint">导出或恢复当前工作区的对话、记忆、任务与回执（不含密钥与项目文件）。</p>
    {workspaceError ? <p className="error" role="alert">{workspaceError} <button type="button" className="btn-secondary" disabled={working} onClick={() => void readWorkspace()}>重新读取</button></p> : null}
    {originalWorkspace ? <div className="memory-setup-preview">
      <strong>当前是恢复工作区</strong>
      <p>原工作区仍在：{originalWorkspace}。独立后台安排不会因界面切换自动停止；恢复区默认未接通后台服务和 Telegram。</p>
      <div className="actions"><button type="button" className="btn-secondary" disabled={busy || working} onClick={() => setActivatePreview("return")}>返回原工作区…</button></div>
    </div> : null}
    <div className="memory-actions">
      <button type="button" className="btn-secondary" disabled={busy || working} onClick={() => void perform("backup")}>导出备份</button>
      <button type="button" className="btn-secondary" disabled={busy || working} onClick={() => void perform("preview")}>选择备份恢复…</button>
    </div>
    <details className="capability-technical"><summary>技术详情</summary><p className="hint">导出时锁住相关存储写入；若正在写入请稍后重试，不导出部分备份。备份正文仍可能含敏感对话，请保存在可信位置；项目文件需另行备份。</p></details>
    {preview && !restored ? <div className="memory-setup-preview">
      <strong>核对恢复范围</strong>
      <p>来源工作区：{preview.originWorkspace}</p>
      <p>{preview.createdAt} · {preview.threads} 个对话 · {preview.files} 个数据文件</p>
      <p className="hint">包含：{preview.stores.map((name) => ({ "memory.json": "记忆", "tasks.json": "安排", "work-tasks.json": "工作任务", "rss.json": "RSS", "dreaming.json": "经验方法" })[name] ?? name).join("、") || "已保存的对话与回执"}。创建独立副本、不覆盖原数据，也不带入凭据；旧单次排期取消、重复排期暂停，不恢复授权或连接。</p>
      <div className="actions">
        <button type="button" className="btn-primary" disabled={busy || working} onClick={() => void perform("restore")}>确认范围并选择保存位置</button>
        <button type="button" className="btn-secondary" disabled={working} onClick={() => setPreview(null)}>取消</button>
      </div>
    </div> : null}
    {restored ? <div className="memory-actions"><button type="button" className="btn-secondary" disabled={busy || working} onClick={() => setActivatePreview("activate")}>打开恢复工作区…</button></div> : null}
    {activatePreview ? <div className="memory-setup-preview">
      <strong>{activatePreview === "return" ? "返回原工作区？" : "接回恢复后的对话和记忆？"}</strong>
      <p>当前主助手将停止并在所选工作区重新连接；若有番茄钟或执行则拒绝切换。已有独立后台 worker 不随此切换停止；恢复区不会自动连接 Telegram 或开启服务。原对话和已保存草稿保留。</p>
      <div className="actions">
        <button type="button" className="btn-primary" disabled={busy || working} onClick={() => void perform(activatePreview)}>{activatePreview === "return" ? "确认返回原工作区" : "确认停止主常驻助手并接回"}</button>
        <button type="button" className="btn-secondary" disabled={working} onClick={() => setActivatePreview(null)}>取消</button>
      </div>
    </div> : null}
    {working ? <p role="status">正在处理，请勿退出…</p> : null}
    {message ? <p role="status">{message}</p> : null}
    {error ? <p className="error" role="alert">{error}</p> : null}
  </section>;
}

export function ComputerConnectionSetting({ info, busy, embedded = false }: { info: AppInfo; busy: boolean; embedded?: boolean }) {
  const [view, setView] = useState<ComputerConnectionView | null>(null);
  const [path, setPath] = useState("");
  const [bundleIds, setBundleIds] = useState("");
  const [drivers, setDrivers] = useState<string[]>([]);
  const [health, setHealth] = useState<ComputerConnectionCheck | null>(null);
  const [working, setWorking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (typeof window === "undefined" || !window.runloom.getComputerConnection || !window.runloom.findComputerDrivers || !window.runloom.checkComputerConnection || !window.runloom.saveComputerConnection) return null;
  const locked = busy || working || !!info.runtimeRecovery;
  const perform = async (operation: () => Promise<void>) => {
    setWorking(true);
    setError(null);
    try {
      await operation();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setWorking(false);
    }
  };
  const load = async () => {
    const current = await window.runloom.getComputerConnection!();
    setView(current);
    setPath(current.executable);
    setBundleIds(current.allowedBundleIds.join("\n"));
    setHealth(null);
  };
  const content = <>
    <div className="setting-head">
      <strong>电脑控制连接 · {info.computer.enabled ? "已开启" : "未启用"}</strong>
      <button type="button" className="btn-secondary" disabled={locked} onClick={() => void perform(load)}>{view ? "刷新连接设置" : "设置连接"}</button>
    </div>
    <p className="hint">配置 Cua 驱动程序与允许控制的应用名单。</p>
    {view ? <div className="setting-form-stack">
      <div className="capability-confirm" role="group" aria-label="电脑控制授权说明"><p>明确填写允许控制的应用 Bundle ID，驱动必须在授权目录之外。连接检查只读取运行应用列表；观察已授权应用免逐条确认，同一应用的操作在当前任务内批准一次后沿用。不会自动安装驱动或启动服务，系统辅助功能权限需在 macOS 中由你设置。</p></div>
      <label>驱动程序绝对路径<input disabled={locked} value={path} placeholder="/usr/local/bin/cua-driver" onChange={(e) => {
        setPath(e.target.value);
        setHealth(null);
      }} /></label>
      <div className="memory-actions">
        <button type="button" className="btn-secondary" disabled={locked} onClick={() => void perform(async () => setDrivers(await window.runloom.findComputerDrivers!()))}>查找已安装驱动</button>
        <button type="button" className="btn-secondary" disabled={locked || !path} onClick={() => void perform(async () => setHealth(await window.runloom.checkComputerConnection!(path)))}>确认检查连接与运行应用</button>
      </div>
      {drivers.length ? <select aria-label="已安装驱动" disabled={locked} value="" onChange={(e) => {
        setPath(e.target.value);
        setHealth(null);
      }}><option value="">选择程序</option>{drivers.map((driver) => <option key={driver} value={driver}>{driver}</option>)}</select> : null}
      {health ? <div className="memory-setup-preview" role="status">{health.ok ? <><p>连接可达；辅助功能权限尚未检查。</p><p className="hint">运行应用：{health.apps.join("、") || "无"}</p></> : <p className="error">{health.error.message}</p>}</div> : null}
      <label>允许控制的应用 Bundle ID（每行一个，最多 16 个）<textarea disabled={locked} value={bundleIds} onChange={(e) => setBundleIds(e.target.value)} placeholder="com.apple.TextEdit" /></label>
      <div className="actions">
        {view.enabled ? <button type="button" className="btn-danger" disabled={locked} onClick={() => void perform(async () => {
          await window.runloom.saveComputerConnection!({ enabled: false, executable: view.executable, allowedBundleIds: view.allowedBundleIds, expectedRevision: view.revision });
          await load();
        })}>停用电脑控制</button> : null}
        <button type="button" className="btn-primary" disabled={locked || !path || !bundleIds.trim()} onClick={() => void perform(async () => {
          await window.runloom.saveComputerConnection!({ enabled: true, executable: path, allowedBundleIds: bundleIds.split(/\s+/).filter(Boolean), expectedRevision: view.revision });
          await load();
        })}>确认允许这些应用并启用</button>
      </div>
    </div> : null}
    {working ? <p role="status">正在处理连接设置…</p> : null}
    {error ? <p role="alert" className="error">{error}</p> : null}
  </>;
  return embedded
    ? <div className="capability-inline-sub" role="group" aria-label="电脑控制连接">{content}</div>
    : <section className="setting-block" aria-label="电脑控制连接">{content}</section>;
}

export function herdrEmptyNotices(state: { searched: boolean; loading: boolean; sessions: number; session: string; panes: number }) {
  return {
    sessions: state.searched && !state.loading && state.sessions === 0 ? "没有找到 Herdr 会话。不会自动启动 Herdr；请先在终端里启动会话，再重新查找。" : null,
    panes: state.session !== "" && !state.loading && state.panes === 0 ? "这个会话里没有可用终端。换一个会话，或在该会话中打开终端后重新查找。" : null,
  };
}

export function HerdrTargetSetting({ info, busy, embedded = false }: { info: AppInfo; busy: boolean; embedded?: boolean }) {
  const [sessions, setSessions] = useState<HerdrSession[]>([]);
  const [panes, setPanes] = useState<HerdrPane[]>([]);
  const [session, setSession] = useState("");
  const [paneId, setPaneId] = useState("");
  const [loading, setLoading] = useState(false);
  const [searched, setSearched] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (typeof window === "undefined" || !window.runloom.listHerdrSessions || !window.runloom.listHerdrPanes || !window.runloom.setHerdrTarget) return null;
  const locked = busy || loading || !!info.runtimeRecovery || !info.projectDirectory;
  const perform = async (action: () => Promise<void>) => {
    setLoading(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setLoading(false);
    }
  };
  const pane = panes.find((item) => item.paneId === paneId);
  const notices = herdrEmptyNotices({ searched, loading, sessions: sessions.length, session, panes: panes.length });
  const content = <>
    <div className="setting-head">
      <strong>Herdr 终端目标</strong>
      <div className="memory-actions">
        <button type="button" className="btn-secondary" disabled={locked} onClick={() => void perform(async () => {
          setSession("");
          setPaneId("");
          setPanes([]);
          setSessions([]);
          setSessions(await window.runloom.listHerdrSessions!());
          setSearched(true);
        })}>查找会话</button>
        {info.terminalTarget ? <button type="button" className="btn-danger" disabled={locked} onClick={() => void perform(() => window.runloom.setHerdrTarget!({ target: null, expected: info.terminalTarget! }))}>解除目标</button> : null}
      </div>
    </div>
    <p className="setting-status">{info.terminalTarget ? `已选择：${info.terminalTarget.session} / ${info.terminalTarget.paneId}` : "尚未选择终端"}</p>
    <p className="hint">绑定一个运行中的 Herdr 终端，供桌面与 Telegram 读写协作。</p>
    {notices.sessions ? <p role="status">{notices.sessions}</p> : null}
    {sessions.length ? <label>会话<select aria-label="Herdr 会话" disabled={locked} value={session} onChange={(e) => {
      const name = e.target.value;
      setSession(name);
      setPaneId("");
      setPanes([]);
      if (name) void perform(async () => setPanes(await window.runloom.listHerdrPanes!(name)));
    }}><option value="">请选择会话</option>{sessions.map((item) => <option key={item.name} value={item.name} disabled={!item.running}>{item.name}{item.running ? "" : "（未运行）"}</option>)}</select></label> : null}
    {session && !loading ? <label>终端<select aria-label="Herdr 终端" disabled={locked} value={paneId} onChange={(e) => setPaneId(e.target.value)}>
      <option value="">请选择终端</option>{panes.map((item) => <option key={item.paneId} value={item.paneId}>{item.paneId}{item.title ? ` · ${item.title}` : ""}</option>)}
    </select></label> : null}
    {notices.panes ? <p role="status">{notices.panes}</p> : null}
    {pane ? <div className="actions"><button type="button" className="btn-primary" disabled={locked} onClick={() => void perform(() => window.runloom.setHerdrTarget!({ target: { session, paneId: pane.paneId, terminalId: pane.terminalId }, expected: info.terminalTarget ?? null }))}>确认选择此终端</button></div> : null}
    {loading ? <p role="status">正在读取终端目标…</p> : null}
    {error ? <p role="alert" className="error">{error}</p> : null}
  </>;
  return embedded
    ? <div className="capability-inline-sub" role="group" aria-label="Herdr 终端目标">{content}</div>
    : <section className="setting-block" aria-label="Herdr 终端目标">{content}</section>;
}

const HERDR_CANDIDATE_STATUS = { idle: "空闲", working: "正在执行", blocked: "等待答复", done: "上次执行已结束" };

export function HerdrSelectionCard({ selection, onError }: { selection: PendingHerdrSelection; onError: (message: string | null) => void }) {
  const inFlight = useRef<string | null>(null);
  const [decidingId, setDecidingId] = useState<string | null>(null);
  const deciding = decidingId === selection.selectionId;
  const choose = async (candidateId: string | null) => {
    const id = selection.selectionId;
    if (inFlight.current === id) return;
    inFlight.current = id;
    setDecidingId(id);
    onError(null);
    try {
      const result = await window.runloom.selectHerdrTarget({ selectionId: id, candidateId });
      if (!result.accepted) onError("这次目标选择已失效。请核对当前候选，本次点击未发送输入。");
    } catch {
      onError("目标选择结果未收到。请查看当前选择卡，不会自动重试。");
    } finally {
      if (inFlight.current === id) inFlight.current = null;
      setDecidingId((current) => current === id ? null : current);
    }
  };
  return <section className="card approval" aria-label="本轮 Pi 目标选择" aria-live="polite" data-selection-id={selection.selectionId}>
    <div className="card-head"><strong>在等你：选 Pi 目标</strong><span className="hint">本任务内沿用</span></div>
    <p className="hint">候选刚核对，尚未采用。选中后在当前任务内沿用，直到身份变化或任务结束。第一次发送输入仍需确认。</p>
    <p className="hint">临时句柄不是真实身份；刷新句柄不表示目标消失。</p>
    <div className="approval-content">{selection.candidates.map((candidate) => <div key={candidate.candidateId}>
      <h3>{candidate.title || candidate.target.session}</h3>
      <p>{candidate.target.session} · {HERDR_CANDIDATE_STATUS[candidate.status]}</p>
      <details><summary>目标详情</summary><dl className="approval-target">
        <dt>会话</dt><dd>{candidate.target.session}</dd>
        <dt>Pane</dt><dd>{candidate.target.paneId}</dd>
        <dt>终端</dt><dd>{candidate.target.terminalId}</dd>
        <dt>目录</dt><dd>{candidate.target.authorizedDirectory}</dd>
      </dl></details>
      <button type="button" className="btn-primary" data-candidate-id={candidate.candidateId} disabled={deciding} onClick={() => void choose(candidate.candidateId)}>{deciding ? "正在提交选择…" : "本轮使用"}</button>
    </div>)}</div>
    <div className="actions"><button type="button" className="btn-secondary" disabled={deciding} onClick={() => void choose(null)}>取消选择</button></div>
  </section>;
}

export function telegramConnectionLabel(status: TelegramStatus | null) {
  if (!status) return "正在读取连接状态…";
  if (!status.available) return "请先启用常驻助手";
  if (status.accounts && status.accounts.length > 1) {
    const enabled = status.accounts.filter((item) => item.enabled);
    if (enabled.length === 0) return status.lastError ? "Telegram 状态需核对" : "Telegram 未开启";
    const onlineCount = enabled.filter((item) => item.connection === "online").length;
    if (onlineCount === enabled.length) return `Telegram 已连接（${onlineCount} 个机器人）`;
    if (onlineCount > 0) return `Telegram 部分在线（${onlineCount}/${enabled.length}）`;
    if (enabled.some((item) => item.connection === "connecting")) return "正在连接 Telegram";
    return "Telegram 连接失败";
  }
  return status.lastError && !status.enabled ? "Telegram 状态需核对"
    : !status.enabled ? "Telegram 未开启" : status.connection === "online" ? "Telegram 已连接" : status.connection === "connecting" ? "正在连接 Telegram" : "Telegram 连接失败";
}

export function telegramOwnerSummary(status: TelegramStatus): string {
  if (!status.owner) return "";
  const title = status.activeThread ? humanFacingTitle(status.activeThread.title, "当前对话") : "";
  return `已绑定：${status.owner.name}${title ? ` · 当前对话：${title}` : ""}`;
}

export function normalizeTelegramAccounts(status: TelegramStatus | null): TelegramAccountStatus[] {
  if (!status) return [];
  if (Array.isArray(status.accounts) && status.accounts.length > 0) return status.accounts;
  return [{
    accountId: "default",
    tokenEnvKey: "TELEGRAM_BOT_TOKEN",
    tokenConfigured: status.tokenConfigured,
    enabled: status.enabled,
    connection: status.connection,
    botId: null,
    botUsername: status.botUsername,
    hasTopicsEnabled: false,
    owner: status.owner ? { userId: status.owner.userId, chatId: status.owner.chatId, name: status.owner.name } : null,
    pairing: status.pairing,
    lastError: status.lastError,
  }];
}

export function normalizeTelegramBindings(status: TelegramStatus | null): TelegramBindingStatus[] {
  if (!status) return [];
  if (Array.isArray(status.bindings) && status.bindings.length > 0) {
    return status.bindings.map((binding) => ({
      ...binding,
      topicTitle: binding.messageThreadId !== null
        ? (binding.topicTitle ? humanFacingTitle(binding.topicTitle, `话题 #${binding.messageThreadId}`) : `话题 #${binding.messageThreadId}`)
        : null,
      threadTitle: humanFacingTitle(binding.threadTitle, "当前对话"),
    }));
  }
  if (!status.owner) return [];
  const threadId = status.activeThread?.threadId ?? status.owner.threadId;
  return [{
    key: `default:${status.owner.chatId}:main`,
    accountId: "default",
    botId: 0,
    botUsername: status.botUsername,
    userId: status.owner.userId,
    chatId: status.owner.chatId,
    ownerName: status.owner.name,
    messageThreadId: null,
    topicTitle: null,
    threadId,
    threadTitle: humanFacingTitle(status.activeThread?.title, "当前对话"),
    runState: status.awaitingReview > 0 ? "awaiting_review" : "idle",
    autonomyEnabled: status.autonomyEnabled === true,
    autonomyPaused: status.autonomyPaused === true,
    autonomyThreadBound: status.autonomyThreadBound === true,
    awaitingReviewCount: status.awaitingReview,
    canUnbind: false,
  }];
}

export function telegramBindingSourceLabel(
  binding: Pick<TelegramBindingStatus, "accountId" | "botUsername" | "ownerName" | "messageThreadId" | "topicTitle">,
  multiAccount = false,
): string {
  const botPart = binding.botUsername
    ? `@${binding.botUsername}`
    : multiAccount ? binding.accountId : "";
  const scopePart = binding.messageThreadId !== null
    ? (binding.topicTitle ? `话题：${humanFacingTitle(binding.topicTitle, `#${binding.messageThreadId}`)} (#${binding.messageThreadId})` : `话题 #${binding.messageThreadId}`)
    : (binding.ownerName ? `私聊 · ${binding.ownerName}` : "私聊");
  return multiAccount && botPart ? `${botPart} · ${scopePart}` : scopePart;
}

export function telegramBindingRunStateLabel(state: TelegramBindingRunState): string {
  switch (state) {
    case "running": return "运行中";
    case "awaiting_approval": return "等待确认";
    case "awaiting_review": return "待核对未知效果";
    default: return "空闲";
  }
}

function accountStateLabel(account: TelegramAccountStatus): string {
  if (!account.enabled) return account.tokenConfigured ? "未开启" : "未配置 Token";
  if (account.connection === "online") return "已连接";
  if (account.connection === "connecting") return "连接中";
  if (account.connection === "failed") return "连接失败";
  return "已停用";
}

function safeReviewTitle(item: TelegramStatus["reviews"][number]): string {
  const parts: string[] = [];
  if (item.targetLabel) parts.push(humanFacingTitle(item.targetLabel, "绑定通道"));
  if (item.threadTitle) parts.push(`《${humanFacingTitle(item.threadTitle, "关联对话")}》`);
  else if (item.runId && !isRawIdentifier(item.runId)) parts.push(humanFacingTitle(item.runId, "执行效果未确认"));
  else parts.push(item.taskId ? "工作任务效果未确认" : "执行效果未确认");
  return parts.join(" · ");
}

export function TelegramPanel({ busy, initialStatus = null }: { busy: boolean; initialStatus?: TelegramStatus | null }) {
  const [status, setStatus] = useState<TelegramStatus | null>(initialStatus);
  const [error, setError] = useState("");
  const [working, setWorking] = useState(false);
  const [autonomyPreviewKey, setAutonomyPreviewKey] = useState<string | null>(null);
  const [enablePreviewAccountId, setEnablePreviewAccountId] = useState<string | null>(null);
  const [unbindPreview, setUnbindPreview] = useState<TelegramBindingStatus | null>(null);
  const [review, setReview] = useState<{ key: string; note: string } | null>(null);
  const [deliveryReview, setDeliveryReview] = useState<{ key: string; note: string } | null>(null);
  const [cancelDelivery, setCancelDelivery] = useState<string | null>(null);
  const [arrangements, setArrangements] = useState<AutomationOverview | null>(null);
  const [routePreview, setRoutePreview] = useState<{ id: string; kind: "once" | "recurring"; label: string } | null>(null);
  const [routeTargetKey, setRouteTargetKey] = useState<string>("");
  const [workerState, setWorkerState] = useState("");
  const inFlight = useRef(false);
  const deliveryDetails = useRef<HTMLDetailsElement>(null);

  const act = async (action: () => Promise<TelegramStatus>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setWorking(true);
    setError("");
    try {
      setStatus(await action());
      setEnablePreviewAccountId(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Telegram 状态未确认，请刷新核对。");
    } finally {
      inFlight.current = false;
      setWorking(false);
    }
  };
  useEffect(() => {
    if (window.runloom.telegramStatus) void act(() => window.runloom.telegramStatus!());
  }, []);
  const loadArrangements = async () => {
    setError("");
    try {
      const value = await window.runloom.getAutomationOverview();
      if (!value.ok) throw new Error(value.error.message);
      setArrangements(value.value);
      const worker = await window.runloom.rssWorkerStatus();
      setWorkerState(worker.ok ? worker.running ? "后台任务服务正在运行" : worker.registered ? "后台任务服务已注册，当前未运行" : "后台任务服务未启用；仅连接 Telegram 不会执行到点提醒" : "后台任务服务状态未确认");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "安排读取失败");
    }
  };
  if (!window.runloom.telegramStatus) return null;
  const label = error && !status ? "Telegram 状态未确认" : telegramConnectionLabel(status);
  const accounts = normalizeTelegramAccounts(status);
  const bindings = normalizeTelegramBindings(status);
  const multiAccount = accounts.length > 1;
  const hasRealBindingIds = Boolean(status?.bindings && status.bindings.length > 0);
  const onlineRouteBindings = bindings.filter((item) => {
    if (item.botId <= 0) return false;
    const acct = accounts.find((a) => a.accountId === item.accountId);
    return acct ? acct.enabled : true;
  });
  const selectedRouteTarget = onlineRouteBindings.find((item) => item.key === routeTargetKey) ?? onlineRouteBindings[0] ?? null;
  const singleAccount = !multiAccount ? accounts[0] ?? null : null;
  const isDefaultMainBinding = (binding: TelegramBindingStatus) => binding.accountId === "default" && binding.messageThreadId === null;
  const buildAutonomyPayload = (binding: TelegramBindingStatus, enabled: boolean) => ({
    enabled,
    expectedEnabled: binding.autonomyEnabled,
    expectedOwner: { userId: binding.userId, chatId: binding.chatId },
    ...(!isDefaultMainBinding(binding) && binding.botId > 0 ? { botId: binding.botId, messageThreadId: binding.messageThreadId } : {}),
  });

  return <section className="card" aria-label="Telegram 私聊入口">
    <div className="card-head"><span>从 Telegram 使用 Serika</span><button type="button" className="btn-secondary" disabled={working} onClick={() => void act(() => window.runloom.telegramStatus!())}>刷新状态</button></div>
    <p role="status">{label}{!multiAccount && status?.botUsername ? ` · @${status.botUsername}` : ""}</p>
    {status?.lastError ? <p className="hint">{status.lastError}</p> : null}
    {status?.capacity?.blocked ? <p className="error" role="alert">容量已满，请处理待核对或明确发送失败的项后重新连接。</p> : null}
    {status?.available && !status.tokenConfigured ? <p className="hint">在常驻助手使用的外部环境文件中添加 <code>TELEGRAM_BOT_TOKEN</code>（多机器人可用 <code>TELEGRAM_BOT_ACCOUNTS</code> 或 <code>TELEGRAM_BOT_TOKEN_&lt;名称&gt;</code>），重启服务后再连接；不要把 Token 发到对话里。</p> : null}
    <p className="hint">在手机私聊或话题中交办事项（需保持 Mac 与常驻助手运行联网）。</p>
    {status?.owner ? <div className="telegram-owner-row"><strong>{telegramOwnerSummary(status)}</strong><button type="button" className="btn-secondary" disabled={busy || working} onClick={() => void act(async () => {
      await window.runloom.selectThread(status.activeThread?.threadId ?? status.owner!.threadId);
      return window.runloom.telegramStatus!();
    })}>打开 Telegram 对话</button></div> : null}

    {multiAccount ? <div className="telegram-account-list" role="list" aria-label="已配置的 Telegram 机器人">
      {accounts.map((account) => {
        const displayName = account.botUsername ? `@${account.botUsername}` : account.accountId;
        const topicsHint = account.connection === "online" ? (account.hasTopicsEnabled ? " · 私聊话题已启用" : " · 标准私聊") : "";
        return <div className="telegram-account-row" role="listitem" key={account.accountId}>
          <div className="setting-head">
            <div>
              <strong>{displayName}</strong>
              <span className={`telegram-state-badge${account.connection === "online" ? " is-online" : account.connection === "failed" ? " is-warning" : ""}`}>{accountStateLabel(account)}</span>
              <p className="hint">{account.owner ? `已绑定：${account.owner.name}` : "未绑定账号"}{topicsHint}{!account.tokenConfigured ? ` · 缺少 ${account.tokenEnvKey}` : ""}</p>
              {account.lastError ? <p className="hint">{account.lastError}</p> : null}
            </div>
            <div className="memory-actions">
              {!account.enabled
                ? <button type="button" className="btn-secondary" disabled={busy || working || !status?.available || !account.tokenConfigured} onClick={() => setEnablePreviewAccountId(account.accountId)}>连接…</button>
                : <button type="button" className="btn-danger" disabled={busy || working} onClick={() => void act(() => window.runloom.setTelegramEnabled!(account.accountId === "default" ? false : { accountId: account.accountId, enabled: false }))}>关闭连接</button>}
              {account.connection === "failed" && account.enabled ? <button type="button" className="btn-secondary" disabled={busy || working} onClick={() => void act(() => window.runloom.setTelegramEnabled!(account.accountId === "default" ? true : { accountId: account.accountId, enabled: true }))}>重新连接</button> : null}
              {account.connection === "online" && !account.owner ? <button type="button" className="btn-secondary" disabled={busy || working} onClick={() => void act(() => window.runloom.beginTelegramPairing!(account.accountId === "default" ? undefined : { accountId: account.accountId }))}>生成一次性绑定码</button> : null}
            </div>
          </div>
          {account.pairing ? <div className="memory-setup-preview">
            <strong>在 {displayName} 私聊发送：<code>/start {account.pairing.code}</code></strong>
            <p className="hint">有效至 {new Date(account.pairing.expiresAt).toLocaleTimeString()}。发送后点击刷新，再核对账号。</p>
            {account.pairing.proposed ? <><p>待绑定：{account.pairing.proposed.name} · 账号 {account.pairing.proposed.userId} · 私聊 {account.pairing.proposed.chatId}</p><div className="actions"><button type="button" className="btn-primary" disabled={busy || working} onClick={() => void act(() => window.runloom.confirmTelegramPairing!(account.accountId === "default" ? account.pairing!.code : { accountId: account.accountId, code: account.pairing!.code }))}>确认这是我的账号并绑定</button></div></> : null}
          </div> : null}
        </div>;
      })}
    </div> : null}

    {!multiAccount && singleAccount?.pairing ? <div className="memory-setup-preview">
      <strong>在机器人私聊发送：<code>/start {singleAccount.pairing.code}</code></strong>
      <p className="hint">有效至 {new Date(singleAccount.pairing.expiresAt).toLocaleTimeString()}。发送后点击刷新，再核对账号。</p>
      {singleAccount.pairing.proposed ? <><p>待绑定：{singleAccount.pairing.proposed.name} · 账号 {singleAccount.pairing.proposed.userId} · 私聊 {singleAccount.pairing.proposed.chatId}</p><div className="actions"><button type="button" className="btn-primary" disabled={busy || working} onClick={() => void act(() => window.runloom.confirmTelegramPairing!(singleAccount.pairing!.code))}>确认这是我的账号并绑定</button></div></> : null}
    </div> : null}

    {!multiAccount ? <div className="memory-actions">
      {!status?.enabled ? <button type="button" className="btn-secondary" disabled={busy || working || !status?.available || !status.tokenConfigured} onClick={() => setEnablePreviewAccountId("default")}>连接 Telegram…</button> : <button type="button" className="btn-danger" disabled={busy || working} onClick={() => void act(() => window.runloom.setTelegramEnabled!(false))}>关闭 Telegram 连接</button>}
      {status?.connection === "failed" && status.enabled ? <button type="button" className="btn-secondary" disabled={busy || working} onClick={() => void act(() => window.runloom.setTelegramEnabled!(true))}>重新连接</button> : null}
      {status?.connection === "online" && !status.owner ? <button type="button" className="btn-secondary" disabled={busy || working} onClick={() => void act(() => window.runloom.beginTelegramPairing!())}>生成一次性绑定码</button> : null}
    </div> : null}

    {enablePreviewAccountId ? <div className="memory-setup-preview">
      <strong>允许当前工作区连接{multiAccount ? `「${accounts.find((a) => a.accountId === enablePreviewAccountId)?.botUsername ? `@${accounts.find((a) => a.accountId === enablePreviewAccountId)!.botUsername}` : enablePreviewAccountId}」` : "你的 Telegram 机器人"}？</strong>
      <p>绑定前不接收任务；绑定后仅向该私聊发送你交办的回复和工具确认。不会外发旧桌面对话、自动转发全部提醒或扩大权限。</p>
      <div className="actions"><button type="button" className="btn-primary" disabled={busy || working} onClick={() => void act(() => window.runloom.setTelegramEnabled!(enablePreviewAccountId === "default" ? true : { accountId: enablePreviewAccountId, enabled: true }))}>确认连接</button><button type="button" className="btn-secondary" disabled={working} onClick={() => setEnablePreviewAccountId(null)}>取消</button></div>
    </div> : null}

    {bindings.length > 0 ? <div className="telegram-binding-list" role="list" aria-label="已绑定的私聊与话题">
      {bindings.map((binding) => {
        const isTopic = binding.messageThreadId !== null;
        const singleDefault = bindings.length === 1 && isDefaultMainBinding(binding);
        const sourceLabel = telegramBindingSourceLabel(binding, multiAccount);
        const autonomyStateText = binding.autonomyPaused ? "已暂停" : binding.autonomyEnabled ? "已开启" : "未开启";
        const badgeTone = binding.runState === "awaiting_review"
          ? " is-warning"
          : binding.runState === "awaiting_approval" || binding.runState === "running"
            ? " is-active"
            : "";
        return <div className="telegram-binding-row" role="listitem" key={binding.key}>
          <div className="setting-head">
            <div className="telegram-binding-copy">
              <strong>{sourceLabel}</strong>
              <span className={`telegram-state-badge${badgeTone}`}>{telegramBindingRunStateLabel(binding.runState)}</span>
              <p className="hint">对话：《{humanFacingTitle(binding.threadTitle, "当前对话")}》 · {singleDefault ? "私聊自主执行" : "自主执行"}：{autonomyStateText}{!binding.autonomyEnabled && !binding.autonomyPaused ? "（默认逐次确认）" : ""}</p>
            </div>
            <div className="actions">
              {!singleDefault ? <button type="button" className="btn-secondary" disabled={busy || working} onClick={() => void act(async () => {
                await window.runloom.selectThread(binding.threadId);
                return window.runloom.telegramStatus!();
              })}>打开对话</button> : null}
              {window.runloom.setTelegramAutonomyEnabled && binding.autonomyEnabled && binding.autonomyThreadBound ? <button type="button" className="btn-secondary" disabled={busy || working} onClick={() => setAutonomyPreviewKey(binding.key)}>升级为切换对话通用…</button> : null}
              {window.runloom.setTelegramAutonomyEnabled ? <button type="button" className={binding.autonomyEnabled ? "btn-danger" : "btn-secondary"} disabled={busy || working} onClick={() => binding.autonomyEnabled
                ? void act(() => window.runloom.setTelegramAutonomyEnabled!(buildAutonomyPayload(binding, false)))
                : setAutonomyPreviewKey(binding.key)}>{binding.autonomyEnabled ? (singleDefault ? "关闭私聊自主执行" : "关闭自主执行") : (singleDefault ? "开启私聊自主执行…" : "开启自主执行…")}</button> : null}
              {isTopic && window.runloom.unbindTelegramTopic ? <button type="button" className="btn-danger" disabled={busy || working || !binding.canUnbind} title={!binding.canUnbind ? "仅在话题空闲且无待核对未知效果时可解绑" : undefined} onClick={() => setUnbindPreview(binding)}>解绑话题…</button> : null}
            </div>
          </div>
          {singleDefault ? <p className="hint">允许绑定私聊在当前工作区下切换到的对话中，于授权目录内连续执行操作，与桌面授权独立。</p> : null}
          {binding.autonomyThreadBound ? <p className="hint">{binding.autonomyEnabled ? "当前旧授权仅限原单条对话；切换到其他对话不会沿用，请点击上方重新确认后即可跨对话通用。" : "当前旧授权仅限原单条对话；重新开启并确认后，在当前工作区切换对话即可通用。"}</p> : null}
          {isTopic && !binding.canUnbind ? <p className="hint">该话题当前非空闲或有未知效果待核对，暂不可解绑。</p> : null}
          {autonomyPreviewKey === binding.key ? <div className="memory-setup-preview">
            <strong>{isTopic ? `允许「${sourceLabel}」在当前话题内自主执行？` : `允许 ${binding.ownerName} 从当前绑定私聊在工作区切换对话时自主执行？`}</strong>
            <p>{isTopic ? "仅对当前话题生效，其他话题、其他机器人与后台定时任务不会继承。" : "该私聊在当前工作区下切换到的对话内，"}可连续读取和修改授权目录内的文件，Shell 复用桌面 Seatbelt，默认断网、不可用时拒绝执行。联网的本机 Shell、Computer 操作、通用本机 CLI 和 Herdr 发送在当前任务内各批准一次后沿用；授权目录或允许名单外会直接拒绝、不会执行。固定目标的 Herdr get/read/wait 按只读规则免逐条确认，每次核对终端身份。后台和定时任务不继承此授权。</p>
            <p className="hint">更改在新执行中生效。“停止”会取消当前执行并暂停免确认；手机发送“恢复自主执行”或在此重新授权可恢复。</p>
            <div className="actions">
              <button type="button" className="btn-primary" disabled={busy || working} onClick={() => void act(async () => {
                const next = await window.runloom.setTelegramAutonomyEnabled!(buildAutonomyPayload(binding, true));
                setAutonomyPreviewKey(null);
                return next;
              })}>{isTopic ? "确认授权当前话题" : "确认授权当前私聊"}</button>
              <button type="button" className="btn-secondary" onClick={() => setAutonomyPreviewKey(null)}>取消</button>
            </div>
          </div> : null}
        </div>;
      })}
    </div> : null}

    {unbindPreview ? <div className="memory-setup-preview" role="group" aria-label="确认解绑话题">
      <strong>解绑「{telegramBindingSourceLabel(unbindPreview, multiAccount)}」？</strong>
      <p>解绑后将移除该话题与当前对话的映射、撤回该话题的自主执行授权，并停止该话题未发送的提醒路由。原对话历史与未知回执保留；下次在该话题发消息将新建独立对话并默认逐次确认。</p>
      <div className="actions">
        <button type="button" className="btn-danger" disabled={busy || working} onClick={() => void act(async () => {
          const next = await window.runloom.unbindTelegramTopic!({
            botId: unbindPreview.botId,
            chatId: unbindPreview.chatId,
            messageThreadId: unbindPreview.messageThreadId!,
          });
          setUnbindPreview(null);
          return next;
        })}>确认解绑话题</button>
        <button type="button" className="btn-secondary" disabled={working} onClick={() => setUnbindPreview(null)}>取消</button>
      </div>
    </div> : null}

    <details className="capability-technical"><summary>连接诊断</summary>
      {status?.owner ? <p className="hint">账号 {status.owner.userId} · 私聊 {status.owner.chatId}</p> : null}
      {status?.capacity ? <p className="hint">活动入站 {status.capacity.inputs}/{status.capacity.inputLimit} · 活动投递 {status.capacity.deliveries}/{status.capacity.deliveryLimit}。已结束记录保留归档去重标记。</p> : null}
      <p className="hint">共享当前工作区记忆，各机器人与话题绑定各自独立的对话上下文，互不串台。普通聊天忙时拒绝，不排队；确认、拒绝和停止优先处理。文件和命令是否逐次确认，取决于对应绑定的独立授权；其他工具沿用原权限。</p>
    </details>

    {status && (status.awaitingReview || status.failedDeliveries || status.unknownDeliveries) ? <div className="memory-setup-preview" role="status">
      <p className="error">效果待核对 {status.awaitingReview} · 发送失败 {status.failedDeliveries} · 发送结果未知 {status.unknownDeliveries}。</p>
      <p className="hint">投递失败不重做任务；未知投递不自动重发。</p>
      <div className="actions"><button type="button" className="btn-secondary" onClick={() => {
        if (!deliveryDetails.current) return;
        deliveryDetails.current.open = true;
        deliveryDetails.current.scrollIntoView({ block: "nearest" });
      }}>查看并核对</button></div>
    </div> : null}
    {status?.owner || hasRealBindingIds ? <details ref={deliveryDetails}><summary>提醒投递设置与回执 · 已选择 {status!.routes.length} 项 · 待发送 {status!.pendingDeliveries}</summary>
      <p className="hint">在 Telegram 新建的完整安排发送到创建它的私聊或话题；桌面旧安排必须逐项选择。执行、平台接收和你已阅读是不同状态。</p>
      <div className="memory-actions"><button type="button" className="btn-secondary" disabled={working} onClick={() => void loadArrangements()}>查看可选择的已有安排</button></div>
      {workerState ? <p className="hint">{workerState}</p> : null}
      {arrangements && !arrangements.tasksEnabled ? <p className="hint">当前任务能力已关闭，无法在这里选择新安排；已选定的后台投递不因此停止。</p> : null}
      {arrangements?.truncated ? <p className="hint">只显示最近的部分安排；未显示的安排不会自动选择。</p> : null}
      {arrangements ? [
        ...arrangements.scheduled.filter((x) => x.arrangement && !x.recurringTaskId).map((x) => ({ id: x.id, kind: "once" as const, label: x.promptPreview })),
        ...arrangements.recurring.filter((x) => x.arrangement && x.status === "active").map((x) => ({ id: x.id, kind: "recurring" as const, label: x.promptPreview })),
      ].filter((x) => !status!.routes.some((route) => route.id === x.id && route.kind === x.kind)).map((item) => <div className="capability-row" key={`${item.kind}:${item.id}`}><span>{item.label}</span><button type="button" className="btn-secondary" disabled={working || !status!.enabled} onClick={() => setRoutePreview(item)}>发送到 Telegram…</button></div>) : null}
      {status!.routes.map((item) => <div className="capability-row" key={`${item.kind}:${item.id}`}><span>{item.targetLabel ? `${humanFacingTitle(item.targetLabel, "绑定通道")} · ` : ""}{item.kind === "recurring" ? "定期安排（仅选择后的新结果）" : "一次性安排"}</span><button type="button" className="btn-danger" disabled={working} onClick={() => void act(() => window.runloom.setTelegramTaskRoute!({ id: item.id, kind: item.kind, enabled: false }))}>停止此项 Telegram 投递</button></div>)}
      {routePreview ? <div className="memory-setup-preview">
        <strong>将这项安排的结果发送给 Telegram？</strong>
        <p>{routePreview.label}</p>
        {onlineRouteBindings.length > 1 ? <label>投递目标<select aria-label="提醒投递目标" value={selectedRouteTarget?.key ?? ""} onChange={(e) => setRouteTargetKey(e.target.value)}>{onlineRouteBindings.map((item) => <option key={item.key} value={item.key}>{telegramBindingSourceLabel(item, multiAccount)}</option>)}</select></label> : null}
        <p className="hint">结果正文将外发到所选绑定；定期安排只发送选择之后的新结果。不改变执行权限，也不重做旧任务。</p>
        <div className="actions">
          <button type="button" className="btn-primary" disabled={working || !status!.enabled} onClick={() => void act(async () => {
            const next = await window.runloom.setTelegramTaskRoute!({
              id: routePreview.id,
              kind: routePreview.kind,
              enabled: true,
              ...(selectedRouteTarget && selectedRouteTarget.botId > 0 ? { botId: selectedRouteTarget.botId, messageThreadId: selectedRouteTarget.messageThreadId } : {}),
            });
            setRoutePreview(null);
            return next;
          })}>确认投递目的地</button>
          <button type="button" className="btn-secondary" onClick={() => setRoutePreview(null)}>取消</button>
        </div>
      </div> : null}
      {status!.deliveries.map((item) => <div key={item.key} className="capability-row">
        <div>
          <strong>{item.state === "submitted" ? "平台已接收（不代表已读）" : item.state === "failed" ? "明确发送失败" : item.state === "unknown" ? "发送结果未知，不重发" : "等待发送"}{item.targetLabel ? ` · ${humanFacingTitle(item.targetLabel, "绑定通道")}` : ""}</strong>
          <p className="hint">{item.preview}</p>
          {item.error ? <p className="hint">{item.error}</p> : null}
          {item.reviewReport ? <p className="hint">已记录观察：{item.reviewReport}（原结果仍未知）</p> : null}
        </div>
        <div className="memory-actions">
          {item.retryAllowed ? <button type="button" className="btn-secondary" disabled={working} onClick={() => void act(() => window.runloom.retryTelegramDelivery!(item.key))}>只重试发送</button> : null}
          {window.runloom.resolveTelegramDelivery && ["pending", "failed"].includes(item.state) ? <button type="button" className="btn-danger" disabled={working} onClick={() => setCancelDelivery(item.key)}>停止发送…</button> : null}
          {window.runloom.resolveTelegramDelivery && item.state === "unknown" && !item.reviewReport ? <button type="button" className="btn-secondary" disabled={working} onClick={() => setDeliveryReview({ key: item.key, note: "" })}>记录投递核对…</button> : null}
        </div>
      </div>)}
      {cancelDelivery ? <div className="memory-setup-preview">
        <strong>停止这条消息的后续发送？</strong>
        <p>保留原任务和执行回执；不会撤回已经提交的消息，也不会重做任务。</p>
        <div className="actions">
          <button type="button" className="btn-primary" disabled={working} onClick={() => void act(async () => {
            const value = await window.runloom.resolveTelegramDelivery!({ key: cancelDelivery, action: "cancel" });
            setCancelDelivery(null);
            return value;
          })}>确认停止发送</button>
          <button type="button" className="btn-secondary" onClick={() => setCancelDelivery(null)}>返回</button>
        </div>
      </div> : null}
      {deliveryReview ? <div className="memory-setup-preview">
        <strong>记录手机上实际看到的投递情况</strong>
        <p>原记录仍是未知，不会改成成功或重发；处理后允许归档其去重与核对记录。</p>
        <textarea aria-label="投递核对观察" value={deliveryReview.note} maxLength={2000} onChange={(e) => setDeliveryReview({ ...deliveryReview, note: e.target.value })} />
        <div className="actions">
          <button type="button" className="btn-primary" disabled={working || !deliveryReview.note.trim()} onClick={() => void act(async () => {
            const value = await window.runloom.resolveTelegramDelivery!({ ...deliveryReview, action: "review" });
            setDeliveryReview(null);
            return value;
          })}>保存核对观察</button>
          <button type="button" className="btn-secondary" onClick={() => setDeliveryReview(null)}>返回</button>
        </div>
      </div> : null}
    </details> : null}
    {status?.reviews.map((item) => <div key={item.key} className="capability-row">
      <div>
        <strong>需核对：{safeReviewTitle(item)}</strong>
        {item.preview ? <p className="hint">{humanFacingTitle(item.preview, "")}</p> : null}
        <p className="hint">{item.taskId ? "先在工作任务中核对未知效果，再报告已完成核对。" : "先打开所属对话，检查执行回执及实际文件或应用状态。"}</p>
      </div>
      <div className="memory-actions">
        {item.threadId ? <button type="button" className="btn-secondary" disabled={busy || working} onClick={() => void act(async () => {
          await window.runloom.selectThread(item.threadId!);
          return window.runloom.telegramStatus!();
        })}>打开所属对话</button> : null}
        <button type="button" className="btn-secondary" disabled={busy || working} onClick={() => setReview({ key: item.key, note: "" })}>记录核对观察…</button>
      </div>
    </div>)}
    {review ? <div className="memory-setup-preview">
      <strong>记录你实际观察到的效果</strong>
      <p>这只解除通道的待核对提醒，不修改原回执，不证明成功，也不会重做或恢复授权。</p>
      <textarea aria-label="Telegram 执行核对观察" value={review.note} maxLength={2000} onChange={(e) => setReview({ ...review, note: e.target.value })} />
      <div className="actions">
        <button type="button" className="btn-primary" disabled={busy || working || !review.note.trim()} onClick={() => void act(async () => {
          const value = await window.runloom.reviewTelegramInput!(review);
          setReview(null);
          return value;
        })}>确认已核对并保存观察</button>
        <button type="button" className="btn-secondary" disabled={working} onClick={() => setReview(null)}>取消</button>
      </div>
    </div> : null}
    {error ? <p className="error" role="alert">{error}</p> : null}
  </section>;
}
