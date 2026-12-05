import React, { Fragment } from "react";
import type { CapabilityStatus } from "@serika/assistant";
import type { AppInfo } from "../../shared/ui-contract.js";

type McpCapability = CapabilityStatus["mcp"];
type McpServerView = Extract<McpCapability, { servers: unknown }>["servers"][number];

/**
 * Maps raw MCP assembly errors onto fixed host-authored categories and troubleshooting hints.
 * Never interpolates substrings from `raw`, preventing external error payloads or credentials from entering the DOM.
 */
export function describeMcpFailure(raw: string | undefined): string {
  if (!raw || !raw.trim()) {
    return "启动或工具发现失败；请检查工作区外可信配置与服务进程。";
  }
  if (/^MCP (?:initialize|tools\/list) RPC error:/i.test(raw) || /\bRPC error:/i.test(raw)) {
    return "外部服务返回协议错误（已隐藏外部诊断原文）；请在本机独立检查该服务日志与凭据配置。";
  }
  if (/^MCP (?:initialize|tools\/list) timed out\b/i.test(raw) || /\btimed out\b/i.test(raw)) {
    return "连接或工具发现超时；请检查工作区外可信配置中的超时设置与服务响应。";
  }
  if (/^(?:Unable to spawn MCP server|MCP server [A-Za-z0-9_-]+ process error:)/i.test(raw)) {
    if (/\bENOENT\b/i.test(raw)) {
      return "未找到服务可执行文件；请核对工作区外可信配置中的命令路径。";
    }
    if (/\b(?:EACCES|EPERM)\b/i.test(raw)) {
      return "服务可执行文件缺少运行权限；请检查工作区外可信配置与文件权限。";
    }
    return "服务进程启动失败；请检查工作区外可信配置中的命令与运行环境。";
  }
  if (/exited \(|connection closed|stream failed|transport write failed/i.test(raw)) {
    return "服务进程已退出或连接中断；请检查外部服务运行状态与可信环境配置。";
  }
  if (/JSON-RPC|jsonrpc|stdout frame exceeds|invalid (?:initialize|tools\/list) result|response missing result|duplicate nextCursor|duplicate tool names/i.test(raw)) {
    return "外部服务响应不符合 MCP 协议或工具定义无效；请检查该服务版本与输出格式。";
  }
  return "启动或工具发现失败（已隐藏外部诊断原文）；请检查工作区外可信配置与服务进程。";
}

function serverStatePresentation(server: McpServerView): { label: string; className: string; emptyToolsText: string } {
  if (!server.enabled || server.state === "disabled") {
    return { label: "未启用", className: "capability-status", emptyToolsText: "未启用，未注册对话工具。" };
  }
  if (server.state === "failed") {
    return { label: "已启用 · 启动/发现失败", className: "capability-status mcp-status-failed", emptyToolsText: "启动或工具发现失败，未注册对话工具。" };
  }
  if (server.state === "registered") {
    return { label: "已启用 · 已注册", className: "capability-status enabled", emptyToolsText: "已注册对话工具。" };
  }
  return { label: "已启用 · 未注册工具", className: "capability-status", emptyToolsText: "已启用，但未发现匹配白名单的可用工具。" };
}

/** Read-only view of host-declared static allowlist stdio MCP servers. */
export function McpStatusPanel({ info }: { info: AppInfo }) {
  const mcp = info.capabilities?.mcp;
  const unavailable = info.runtimeRecovery !== undefined;

  if (!mcp) {
    return <section className="setting-block" aria-label="静态 MCP 扩展">
      <div className="setting-head">
        <strong>静态 MCP 扩展</strong>
        <span className="capability-status">未就绪</span>
      </div>
      {unavailable ? <p className="error" role="status">连接未恢复。以下状态来自上次连接，不能当作当前生效状态。</p> : null}
      <p className="hint">未收到宿主能力状态，请重新连接后再查看静态 MCP 扩展。</p>
    </section>;
  }

  const servers = mcp.state === "unsupported_dynamic_registration" ? [] : mcp.servers;
  const enabledCount = servers.filter(server => server.enabled).length;
  const summaryLabel = servers.length === 0
    ? "未配置"
    : enabledCount > 0
      ? `只读 · 已启用 ${enabledCount}/${servers.length}`
      : "只读 · 全部未启用";

  return <section className="setting-block" aria-label="静态 MCP 扩展">
    <div className="setting-head">
      <strong>静态 MCP 扩展</strong>
      <span className={`capability-status${enabledCount > 0 ? " enabled" : ""}`}>{summaryLabel}</span>
    </div>
    {unavailable ? <p className="error" role="status">连接未恢复。以下状态来自上次连接，不能当作当前生效状态。</p> : null}
    {servers.length === 0 ? <>
      <p className="hint">当前未配置静态 MCP 扩展。如需接入本地 stdio MCP，请在工作区外的可信配置文件中静态声明；界面只读展示，不暴露密钥，也不提供动态添加或启用入口。</p>
      <small>其他应用安装的 MCP 不会自动继承；每次工具调用均须人工确认且不记忆。</small>
    </> : <>
      <p className="hint">仅按工作区外可信配置文件静态声明装配本地 stdio MCP，每次工具调用须逐次人工确认且不记忆；界面只读展示，不暴露密钥，不提供动态添加入口。</p>
      <div className="mcp-server-list" role="list" aria-label="已配置的静态 MCP Server">
        {servers.map(server => {
          const presentation = serverStatePresentation(server);
          const showDiagnostic = server.state === "failed" || Boolean(server.error?.trim());
          return <div className="capability-row mcp-server-row" role="listitem" key={server.id}>
            <div>
              <div className="mcp-server-head">
                <code className="mcp-server-id">{server.id}</code>
                <span className={presentation.className}>{presentation.label}</span>
              </div>
              {server.registeredTools.length > 0 ? (
                <p className="mcp-server-tools">
                  已注册工具（{server.registeredTools.length}）：
                  {server.registeredTools.map((tool, index) => (
                    <Fragment key={tool}>{index > 0 ? "、" : ""}<code>{tool}</code></Fragment>
                  ))}
                </p>
              ) : (
                <p className="hint">{presentation.emptyToolsText}</p>
              )}
              {showDiagnostic ? (
                <p className="error mcp-server-diagnostic" role="status">
                  诊断：{describeMcpFailure(server.error)}
                </p>
              ) : null}
              {server.configuredAllowlist !== null ? (
                <small>静态白名单：{server.configuredAllowlist.length > 0 ? server.configuredAllowlist.join("、") : "空（拒绝全部工具）"}</small>
              ) : null}
            </div>
          </div>;
        })}
      </div>
      <small>配置与工具注册不证明外部服务健康；修改配置需在工作区外可信配置文件中完成并重新加载。</small>
    </>}
  </section>;
}
