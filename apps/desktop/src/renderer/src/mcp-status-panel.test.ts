import assert from "node:assert/strict";
import { it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { CapabilityStatus } from "@serika/assistant";
import type { AppInfo } from "../../shared/ui-contract.js";
import { McpStatusPanel, sanitizeMcpDiagnostic } from "./mcp-status-panel.js";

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

it("McpStatusPanel renders configured static servers with registered tools, disabled state, and sanitized failure diagnostics", () => {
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
          id: "broken",
          enabled: true,
          configuredAllowlist: ["ping"],
          registeredTools: [],
          state: "failed",
          error: "\x1b[31mAuth failed:\x1b[0m Bearer super-secret-jwt\napi_key=topsecret123 sk-live1234567890abcd <script>alert(1)</script>",
        },
      ],
    }),
  }));

  assert.match(html, /只读 · 已启用 2\/3/);
  assert.match(html, />docs<\/code>/);
  assert.match(html, />已启用 · 已注册<\/span>/);
  assert.match(html, /已注册工具（2）：<code>mcp_docs__search<\/code>、<code>mcp_docs__get_page<\/code>/);
  assert.match(html, /静态白名单：search、get_page/);

  assert.match(html, />notes<\/code>/);
  assert.match(html, />未启用<\/span>/);
  assert.match(html, /未启用，未注册对话工具/);

  assert.match(html, />broken<\/code>/);
  assert.match(html, />已启用 · 启动\/发现失败<\/span>/);
  assert.match(html, /诊断：Auth failed: Bearer \[已脱敏\] api_key=\[已脱敏\] \[已脱敏\] &lt;script&gt;alert\(1\)&lt;\/script&gt;/);

  // Read-only invariant + no secret leakage + no raw HTML injection + no UUID leakage.
  assert.doesNotMatch(html, /<button|<input|<select|<textarea/);
  assert.doesNotMatch(html, /super-secret-jwt|topsecret123|sk-live1234567890abcd/);
  assert.doesNotMatch(html, /<script\b/i);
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

it("sanitizeMcpDiagnostic strips ANSI/control characters, redacts credentials, and falls back on blank errors", () => {
  assert.equal(
    sanitizeMcpDiagnostic(undefined),
    "启动或工具发现失败，请检查工作区外可信配置与服务进程。",
  );
  assert.equal(
    sanitizeMcpDiagnostic("  \x1b[31m\n\t\r\x00  "),
    "启动或工具发现失败，请检查工作区外可信配置与服务进程。",
  );
  assert.equal(
    sanitizeMcpDiagnostic("spawn ENOENT\ntoken=ghp_abcdef1234567890\tpassword:hunter2 xoxb-1234567890-secret"),
    "spawn ENOENT token=[已脱敏] password:[已脱敏] [已脱敏]",
  );
});
