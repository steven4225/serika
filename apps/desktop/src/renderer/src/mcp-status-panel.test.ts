import assert from "node:assert/strict";
import { it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CapabilityStatus } from "@serika/assistant";
import type { AppInfo } from "../../shared/ui-contract.js";
import { describeMcpFailure, McpStatusPanel } from "./mcp-status-panel.js";

function infoWithMcp(mcp: CapabilityStatus["mcp"] | undefined, extra?: Partial<AppInfo>): AppInfo {
  return {
    threadId: "11111111-2222-3333-4444-555555555555",
    workspaceRoot: "/workspace/serika",
    computer: { enabled: false, allowedBundleIds: [] },
    ...(mcp ? { capabilities: { mcp } as CapabilityStatus } : {}),
    ...extra,
  } as AppInfo;
}

it("McpStatusPanel renders concise read-only empty state when no static MCP servers are configured", () => {
  const html = renderToStaticMarkup(createElement(McpStatusPanel, {
    info: infoWithMcp({
      state: "unsupported_dynamic_registration",
      note: "当前宿主只注册内置集成；其他应用安装的 MCP/CUA 不会自动继承。",
    }),
  }));
  assert.match(html, /class="setting-block"/);
  assert.match(html, /aria-label="静态 MCP 扩展"/);
  assert.match(html, />未配置<\/span>/);
  assert.match(html, /工作区外的可信配置文件中静态声明/);
  assert.match(html, /不暴露密钥/);
  assert.match(html, /不提供动态添加或启用入口/);
  assert.doesNotMatch(html, /<button|<input|<select|<textarea|11111111-2222-3333-4444-555555555555/);
});

it("McpStatusPanel renders configured servers and never leaks raw external error payloads or quoted JSON credentials into HTML", () => {
  const html = renderToStaticMarkup(createElement(McpStatusPanel, {
    info: infoWithMcp({
      state: "static_allowlist",
      note: "仅按宿主工作区外静态配置装配 stdio MCP",
      servers: [
        {
          id: "docs",
          enabled: true,
          configuredAllowlist: ["search", "get_page"],
          registeredTools: ["mcp_docs__search", "mcp_docs__get_page"],
          state: "registered",
        },
        {
          id: "notes",
          enabled: false,
          configuredAllowlist: null,
          registeredTools: [],
          state: "disabled",
        },
        {
          id: "rpc-leak",
          enabled: true,
          configuredAllowlist: ["ping"],
          registeredTools: [],
          state: "failed",
          error: 'MCP initialize RPC error: {"apiKey":"SYNTH_JSON_CRED_9f8e7d","clientSecret":"QUOTED_SECRET_42","dsn":"postgres://admin:pw123@db.internal/app"} <script>alert(1)</script>',
        },
        {
          id: "raw-leak",
          enabled: true,
          configuredAllowlist: ["sync"],
          registeredTools: [],
          state: "failed",
          error: 'RAW_EXTERNAL_DIAG_MARKER X-Vendor-Auth="VENDOR_SECRET_888" /Users/alice/.secret/mcp.json',
        },
      ],
    }),
  }));

  assert.match(html, /只读 · 已启用 3\/4/);
  assert.match(html, />docs<\/code>/);
  assert.match(html, />已启用 · 已注册<\/span>/);
  assert.match(html, /已注册工具（2）：<code>mcp_docs__search<\/code>、<code>mcp_docs__get_page<\/code>/);
  assert.match(html, /静态白名单：search、get_page/);

  assert.match(html, />notes<\/code>/);
  assert.match(html, />未启用<\/span>/);
  assert.match(html, /未启用，未注册对话工具/);

  assert.match(html, />rpc-leak<\/code>/);
  assert.match(html, /诊断：外部服务返回协议错误（已隐藏外部诊断原文）；请在本机独立检查该服务日志与凭据配置。/);

  assert.match(html, />raw-leak<\/code>/);
  assert.match(html, /诊断：启动或工具发现失败（已隐藏外部诊断原文）；请检查工作区外可信配置与服务进程。/);

  // Invariants: strictly read-only, zero external diagnostic text or credentials in DOM, zero raw HTML, zero UUIDs.
  assert.doesNotMatch(html, /<button|<input|<select|<textarea/);
  assert.doesNotMatch(
    html,
    /SYNTH_JSON_CRED_9f8e7d|QUOTED_SECRET_42|pw123|db\.internal|RAW_EXTERNAL_DIAG_MARKER|VENDOR_SECRET_888|\/Users\/alice|apiKey|clientSecret/,
  );
  assert.doesNotMatch(html, /<\/?script\b/i);
  assert.doesNotMatch(html, /11111111-2222-3333-4444-555555555555/);
});

it("McpStatusPanel handles missing capabilities and runtimeRecovery without crashing", () => {
  const missingHtml = renderToStaticMarkup(createElement(McpStatusPanel, {
    info: infoWithMcp(undefined, { runtimeRecovery: { state: "failed", message: "连接断开" } }),
  }));
  assert.match(missingHtml, />未就绪<\/span>/);
  assert.match(missingHtml, /连接未恢复/);
  assert.match(missingHtml, /未收到宿主能力状态/);
  assert.doesNotMatch(missingHtml, /<button|<input/);
});

it("describeMcpFailure classifies host transport/protocol errors without echoing raw error text", () => {
  assert.equal(
    describeMcpFailure(undefined),
    "启动或工具发现失败；请检查工作区外可信配置与服务进程。",
  );
  assert.equal(
    describeMcpFailure("   \n\t  "),
    "启动或工具发现失败；请检查工作区外可信配置与服务进程。",
  );
  assert.equal(
    describeMcpFailure("Unable to spawn MCP server docs: spawn /opt/secret-bin ENOENT"),
    "未找到服务可执行文件；请核对工作区外可信配置中的命令路径。",
  );
  assert.equal(
    describeMcpFailure("MCP server docs process error: spawn /opt/secret-bin EACCES"),
    "服务可执行文件缺少运行权限；请检查工作区外可信配置与文件权限。",
  );
  assert.equal(
    describeMcpFailure("MCP initialize timed out after 5000ms; outcome is unknown"),
    "连接或工具发现超时；请检查工作区外可信配置中的超时设置与服务响应。",
  );
  assert.equal(
    describeMcpFailure("MCP server docs exited (code 1)"),
    "服务进程已退出或连接中断；请检查外部服务运行状态与可信环境配置。",
  );
  assert.equal(
    describeMcpFailure("MCP server docs emitted invalid JSON-RPC frame"),
    "外部服务响应不符合 MCP 协议或工具定义无效；请检查该服务版本与输出格式。",
  );
  // External RPC error containing ENOENT/timed out inside untrusted payload must still classify as external RPC error and never echo text.
  const spoofedRpc = describeMcpFailure('MCP tools/list RPC error: ENOENT timed out {"token":"LEAK_ME_NOT"}');
  assert.equal(
    spoofedRpc,
    "外部服务返回协议错误（已隐藏外部诊断原文）；请在本机独立检查该服务日志与凭据配置。",
  );
  assert.doesNotMatch(spoofedRpc, /LEAK_ME_NOT|ENOENT/);
});
