import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  memoryConsolidationFailureText,
  type CapabilityStatus,
  type FormalMemory,
  type MemoryMaintenance,
  type MemoryReferenceSnapshot,
  type ModelCallRecord,
  type ModelPurpose,
  type SkillSummary,
} from "@serika/assistant";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { contextOverview } from "../../shared/ui-contract.js";
import { toListRunsResponse } from "../../shared/execution-records.js";
import type { ResidentServiceState } from "../../shared/ui-contract.js";
import { telegramUnavailable, type TelegramStatus } from "../../shared/ui-contract.js";
import type { AppInfo, ExecutionRunRecord, ExecutionToolRecord } from "../../shared/ui-contract.js";
import {
  CurrentMemoryDetails,
  MemoryExtractionFailures,
  MemoryFolders,
  MemoryPanel,
  MemoryReferenceDetails,
  consolidationStatusLabel,
  detailWriteIsStale,
  memorySetupChanges,
  memorySetupNeeded,
  readMemoryFile,
} from "./formal-memories.js";
import {
  BuildIdentityPanel,
  ComputerConnectionSetting,
  ContextPanel,
  HerdrTargetSetting,
  McpStatusPanel,
  ModelPresetBadge,
  ResidentServicePanel,
   SETTINGS_OTHER_ROWS,
  backgroundActionAllowed,
  backgroundServiceLabel,
  describeMcpFailure,
  herdrEmptyNotices,
  notificationPermissionLabel,
  residentServiceLabel,
  settingsRefreshNeedsRemount,
  settingsRouteForInitial,
  TelegramPanel,
  telegramConnectionLabel,
  telegramOwnerSummary,
} from "./personal/settings.js";
import {
  PERSONAL_COMPACT_BREAKPOINT,
  PERSONAL_SIDEBAR_KEY,
  PERSONAL_SPLIT_KEY,
  backFrom,
  backLabel,
  clampChatFraction,
  dashboardTabForDetail,
  loadChatFraction,
  loadSidebarOpen,
  pagesAfterOpen,
} from "./personal/today.js";
import {
  ModelUsagePanel,
  RecordsPanel,
  RunTimeline,
  costLabel,
  durationLabel,
  runTimeline,
  usageLabel,
} from "./records.js";
import {
  PomodoroCapsule,
  RssPanel,
  automationStatuses,
  formatPomodoroRemaining,
  skillSchedulePreview,
  validPomodoroMinutes,
  type SkillScheduleDraft,
} from "./skills-panel.js";

describe("MCP status, execution timelines, model usage, and split-pane layout", () => {
  it("redacts MCP external diagnostics/credentials, classifies transport errors, and bounds split layout", () => {
    const mkMcpInfo = (mcp?: CapabilityStatus["mcp"], extra?: Partial<AppInfo>): AppInfo => ({
      threadId: "11111111-2222-3333-4444-555555555555",
      workspaceRoot: "/workspace/serika",
      computer: { enabled: false, allowedBundleIds: [] },
      ...(mcp ? { capabilities: { mcp } as CapabilityStatus } : {}),
      ...extra,
    } as AppInfo);

    const emptyMcp = renderToStaticMarkup(createElement(McpStatusPanel, { info: mkMcpInfo({ state: "unsupported_dynamic_registration", note: "静态" }) }));
    assert.match(emptyMcp, /aria-label="静态 MCP 扩展"[\s\S]*>未配置</);
    assert.doesNotMatch(emptyMcp, /<button|<input|11111111-/);

    const populated = renderToStaticMarkup(createElement(McpStatusPanel, {
      info: mkMcpInfo({
        state: "static_allowlist",
        note: "stdio",
        servers: [
          { id: "docs", enabled: true, configuredAllowlist: ["search"], registeredTools: ["mcp_docs__search"], state: "registered" },
          { id: "notes", enabled: false, configuredAllowlist: null, registeredTools: [], state: "disabled" },
          { id: "rpc-leak", enabled: true, configuredAllowlist: ["ping"], registeredTools: [], state: "failed", error: 'MCP initialize RPC error: {"apiKey":"SECRET_99"} <script>alert(1)</script>' },
          { id: "raw-leak", enabled: true, configuredAllowlist: ["sync"], registeredTools: [], state: "failed", error: 'RAW_MARKER token="VENDOR_88"' },
        ],
      }),
    }));
    assert.match(populated, /只读 · 已启用 3\/4[\s\S]*mcp_docs__search[\s\S]*外部服务返回协议错误/);
    assert.doesNotMatch(populated, /SECRET_99|RAW_MARKER|VENDOR_88|<\/?script|<button|<input/i);
    assert.match(renderToStaticMarkup(createElement(McpStatusPanel, { info: mkMcpInfo(undefined, { runtimeRecovery: { state: "failed", message: "断开" } }) })), /未就绪[\s\S]*连接未恢复/);
    const unreadyMcp = renderToStaticMarkup(createElement(McpStatusPanel, { info: mkMcpInfo(undefined, { runtimeRecovery: { state: "failed", message: "断开" } }) }));
    assert.match(unreadyMcp, /暂时读不到扩展状态，请重新连接后再查看静态 MCP 扩展。/);
    assert.doesNotMatch(unreadyMcp, /宿主/);

    assert.match(describeMcpFailure("Unable to spawn MCP server x: ENOENT"), /未找到服务可执行文件/);
    assert.match(describeMcpFailure("MCP server docs process error: spawn /opt/secret-bin EACCES"), /缺少运行权限/);
    assert.match(describeMcpFailure("MCP initialize timed out after 5000ms; outcome is unknown"), /超时/);
    assert.doesNotMatch(describeMcpFailure('MCP tools/list RPC error: ENOENT {"token":"NO_LEAK"}'), /NO_LEAK|ENOENT/);

    assert.equal(PERSONAL_SPLIT_KEY, "serika:personal-chat-fraction");
    assert.equal(PERSONAL_COMPACT_BREAKPOINT, 906);
    assert.equal(PERSONAL_SIDEBAR_KEY, "serika:personal-sidebar");
    assert.equal(clampChatFraction(1200, 0.5), 0.5);
    assert.equal(clampChatFraction(840, 0.7), 0.5);
    assert.equal(loadChatFraction("NaN"), 0.5);
    assert.equal(loadChatFraction("2"), 0.7);
    assert.equal(loadSidebarOpen("collapsed"), false);
    assert.equal(loadSidebarOpen(null), true);
    assert.equal(dashboardTabForDetail("home"), null);
    assert.equal(dashboardTabForDetail("pomodoro"), null);
    assert.equal(dashboardTabForDetail("reminders"), null);
    assert.equal(dashboardTabForDetail("arrangements"), null);
    assert.equal(dashboardTabForDetail("tasks"), "任务");
    assert.equal(dashboardTabForDetail("memory"), "记忆");
    assert.equal(dashboardTabForDetail("records"), "设置");
    const recordsStack = pagesAfterOpen({ stack: [], current: { tab: "settings", route: "advanced" }, next: { tab: "records", route: "home" }, fresh: false });
    assert.equal(backLabel(recordsStack), "返回高级");
    assert.deepEqual(backFrom(recordsStack).page, { tab: "settings", route: "advanced" });
    assert.equal(SETTINGS_OTHER_ROWS.some((r) => r.route === "advanced"), true);
  });

  it("projects Run timelines and per-purpose model usage without fabricating steps, costs, or completions", () => {
    const at = (s: number) => `2026-10-08T01:00:${String(s).padStart(2, "0")}.000Z`;
    const tool: ExecutionToolRecord = {
      toolCallId: "call", toolName: "write_file", status: "unknown", requestedAt: at(2), startedAt: at(4), finishedAt: null,
      inputPreview: "<script>secret</script>", inputTruncated: false, resultPreview: null, resultTruncated: false, errorPreview: null, shell: null,
    };
    const run: ExecutionRunRecord = {
      runId: "run", threadId: "th", phase: "primary", status: "interrupted", startedAt: at(0), finishedAt: at(9),
      resultTextPreview: null, resultTextTruncated: false, errorPreview: null, tools: [tool],
      trace: {
        version: 1, truncated: true, incomplete: true,
        events: [
          { type: "step.started", stepNumber: 1, sequence: 1, occurredAt: at(0) },
          { type: "model.retry.scheduled", stepNumber: 1, sequence: 2, occurredAt: at(1), nextAttempt: 2, maxAttempts: 3, delayMs: 250, errorCode: "MODEL_TIMEOUT" },
          { type: "step.completed", stepNumber: 1, sequence: 3, occurredAt: at(2), finishReason: "tool-calls", usage: { inputTokens: 10 } },
          { type: "tool.call.approval_required", sequence: 4, occurredAt: at(3), toolCallId: "call" },
          { type: "step.started", stepNumber: 2, sequence: 5, occurredAt: at(6) },
        ],
      },
    };
    const nodes = runTimeline(run);
    assert.deepEqual(nodes.map((n) => n.id), ["start", "event-1", "event-2", "event-4", "tool-call", "event-5", "end"]);
    assert.equal(nodes[4]?.status, "需人工核对");
    assert.equal(nodes[5]?.status, "结束未记录");
    assert.equal(durationLabel(at(1), at(0)), "耗时不可用");
    assert.match(usageLabel({ inputTokens: 0 }), /输入 0 \/ 输出 未报告/);

    const tlHtml = renderToStaticMarkup(createElement(RunTimeline, { run }));
    assert.match(tlHtml, /追踪达到保留上限[\s\S]*&lt;script&gt;/);
    assert.doesNotMatch(tlHtml, /<script>/);
    assert.equal(runTimeline({ ...run, tools: [{ ...tool, status: "completed", resultPreview: '{"ok":false}' }] }).find((n) => n.tool)?.status, "返回失败结果");

    const mkCall = (purpose: ModelPurpose, status: ModelCallRecord["status"] = "returned"): ModelCallRecord => ({
      id: `${purpose}-${status}`, threadId: "th", runId: "run", purpose, provider: "fix", modelId: "mock", status,
      startedAt: at(0), finishedAt: at(1), usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, cacheReadTokens: 0 },
    });
    const page = {
      calls: [...(["chat", "memory_consolidation", "query_rewrite", "context_compaction"] as const).map((p) => mkCall(p)), mkCall("chat", "not_dispatched")],
      droppedCount: 2,
    };
    const recHtml = renderToStaticMarkup(createElement(RecordsPanel, { records: { status: "ready", runs: [], modelUsage: page }, detail: { status: "idle" }, onRefresh() {}, onOpen() {}, onBack() {} }));
    for (const label of ["聊天", "记忆沉淀", "查询改写", "上下文压缩", "缓存读取 0 / 缓存写入 未知", "派发前取消"]) {
      assert.equal(recHtml.includes(label), true);
    }
    assert.equal(toListRunsResponse({ ok: true, value: [] }, page).ok, true);
    assert.equal(costLabel({ ...mkCall("chat"), usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 }, price: { provider: "fix", modelId: "mock", currency: "CNY", inputPerMillion: 2, outputPerMillion: 4 } }), "估算 CNY 0.000280（估算≠账单）");
    assert.match(renderToStaticMarkup(createElement(ModelUsagePanel)), /旧版本未记录/);
  });
});

describe("settings panels: build, schedules, presets, memory, devices, services, context, Telegram, RSS, and Pomodoro", () => {
  it("validates all settings/panel components and pure domain helpers without executing side effects on render", async () => {
    const buildHtml = renderToStaticMarkup(createElement(BuildIdentityPanel, {
      info: {
        loaded: { schemaVersion: 1, id: "0123456789abcdef", version: "0.1.0", builtAt: "2026-10-11T00:00:00Z", frontendSource: { revision: "a".repeat(40), dirty: true }, backendSource: { revision: null, dirty: false }, backendDistFingerprint: "c".repeat(64) },
        backendDistAtStartup: "c".repeat(64), backendMatchesBuild: true, diskBuild: "different", diskBuildId: "fedcba9876543210",
      },
      worker: { ok: true, registered: true, running: true, rssEnabled: true, processStartedAt: "2026-10-10T00:00:00Z" },
    }));
    assert.match(buildHtml, /刷新页面不会更新主进程[\s\S]*worker 启动早于当前桌面构建/);
    assert.match(renderToStaticMarkup(createElement(BuildIdentityPanel, { info: undefined })), /不能确认版本/);

    const skill: SkillSummary = { id: "brief", description: "Text", kind: "text", hash: "a".repeat(64), tools: [], limits: { maxSteps: 1, totalTimeoutMs: 120_000, stepTimeoutMs: 30_000 } } as unknown as SkillSummary;
    const draft: SkillScheduleDraft = { skillId: "brief", input: "Brief", kind: "once", date: "2026-10-08", time: "21:30", weekday: 1, utcOffset: "+08:00" };
    assert.equal(skillSchedulePreview([skill], draft, Date.parse("2026-10-07T00:00:00Z")).input.runAt, "2026-10-08T21:30:00+08:00");
    assert.equal(skillSchedulePreview([skill], { ...draft, kind: "weekly", weekday: 7 }).input.recurrence?.kind, "weekly");
    assert.throws(() => skillSchedulePreview([{ ...skill, tools: ["shell_exec"] }], draft), /无工具/);
    assert.throws(() => skillSchedulePreview([skill], { ...draft, date: "2026-02-30" }, 0));
    assert.match(automationStatuses.interrupted!, /未确定/);

    assert.equal(settingsRouteForInitial("models"), "general");
    assert.equal(settingsRefreshNeedsRemount({ reason: "models", configurationError: "DEEPSEEK_API_KEY" }), false);
    const presetInfo = {
      modelAlias: "command-code/cc", workspaceRoot: "/w", configPath: "/c", computer: { enabled: false, allowedBundleIds: [] }, memory: { enabled: true, autoConsolidate: false }, workTasks: true,
      models: { activePreset: "cc", presets: [{ id: "cc", label: "主力", provider: "command-code", modelId: "deepseek/pro", contextWindowTokens: 128_000, thinking: "high", credential: "present" }, { id: "ds", label: "备用", provider: "deepseek", modelId: "ds", contextWindowTokens: 32_768, thinking: "on", credential: "missing" }] },
    } as AppInfo;
    const badgeHtml = renderToStaticMarkup(createElement(ModelPresetBadge, { info: presetInfo, busy: false, onError() {} }));
    assert.equal(badgeHtml.includes("deepseek/pro"), false);
    assert.match(badgeHtml, /<option value="ds" disabled=""/);

    assert.match(memoryConsolidationFailureText("MEMORY_COMMIT_UNCERTAIN: sync"), /是否写入尚未确认/);
    assert.equal(consolidationStatusLabel(true, { stored: 0, disabled: 0, capacity: { entries: 200, bytes: 1024 }, consolidation: { enabled: false, state: "off" } }, ""), "记忆自动整理：关");
    assert.equal(memorySetupNeeded({ memory: { enabled: true, autoConsolidate: true } } as AppInfo), false);
    assert.equal(memorySetupChanges({ memory: { enabled: false, autoConsolidate: false } } as AppInfo).length, 2);
    assert.equal(detailWriteIsStale({ request: 3, id: "a" }, { request: 4, id: "b" }), true);

    const memEntry: FormalMemory = { id: "m1", revision: 2, text: "复盘先给结论", enabled: true, status: "active", pinned: false, scope: { kind: "workspace" }, source: { kind: "conversation", threadId: "A", messageId: "m", quote: "复盘先给结论", sentAt: null } };
    assert.match(renderToStaticMarkup(createElement(CurrentMemoryDetails, { current: memEntry })), /复盘先给结论[\s\S]*工作区记忆/);
    const refSnap: MemoryReferenceSnapshot & { runId: string } = { runId: "r", messageId: "m", preparedAt: "2026-10-04T00:00:00Z", selected: [{ id: "m1", revision: 2, text: "正文", reason: "snapshot" }], truncated: false, referenceBytes: 64, eligibleCount: 1 };
    assert.match(renderToStaticMarkup(createElement(MemoryReferenceDetails, { reference: refSnap })), /revision 2[\s\S]*正文/);
    const unreadyMem = renderToStaticMarkup(createElement(MemoryPanel, { memory: { enabled: true, autoConsolidate: true }, temporaryThread: false, controllerIdle: true, refreshToken: 0 }));
    assert.match(unreadyMem, /需要更新 Serika 后才能使用记忆文件夹。/);
    assert.doesNotMatch(unreadyMem, /宿主/);
    assert.match(renderToStaticMarkup(createElement(MemoryFolders, { onOpen() {}, library: { revision: 1, folders: [{ id: "f1", name: "设定" }], documents: [{ id: "d1", title: "Char", folderId: "f1", preview: "好", active: true, missing: false, updatedAt: null, scope: { kind: "workspace" } }] } })), /设定[\s\S]*1 篇/);
    const mkFile = (name: string, b: Uint8Array) => ({ name, size: b.byteLength, arrayBuffer: async () => b.buffer } as File);
    assert.equal((await readMemoryFile(mkFile("Note.md", new TextEncoder().encode("# Hi\n")))).title, "Note");
    await assert.rejects(readMemoryFile(mkFile("bad.png", new Uint8Array([1]))), /TXT/);
    await assert.rejects(readMemoryFile(mkFile("bin.md", new Uint8Array([65, 0]))), /UTF-8/);

    const maintFail: MemoryMaintenance = { stored: null, disabled: null, capacity: { entries: 512, bytes: 1024 }, consolidation: { enabled: true, state: "idle" }, storageError: { code: "MEMORY_FILE_INVALID", message: "bad" }, failures: [{ version: 1, stage: "validate", code: "MEMORY_SOURCE_INVALID", message: "抽取来源越界", threadId: "t-a", projectId: "p", at: "2026-10-25T00:00:00Z" }] };
    assert.match(renderToStaticMarkup(createElement(MemoryExtractionFailures, { maintenance: maintFail })), /MEMORY_FILE_INVALID[\s\S]*抽取来源越界/);

    const prevWin = Object.getOwnPropertyDescriptor(globalThis, "window");
    const forbid = () => { throw new Error("render must not invoke IPC"); };
    Object.defineProperty(globalThis, "window", { configurable: true, value: { runloom: { getComputerConnection: forbid, findComputerDrivers: forbid, checkComputerConnection: forbid, saveComputerConnection: forbid, listHerdrSessions() {}, listHerdrPanes() {}, setHerdrTarget() {} } } });
    try {
      assert.match(renderToStaticMarkup(createElement(ComputerConnectionSetting, { info: { computer: { enabled: false, allowedBundleIds: [] } } as AppInfo, busy: false })), /电脑控制连接 · 未启用/);
      assert.match(renderToStaticMarkup(createElement(HerdrTargetSetting, { info: { authorizedDirectory: "/w", terminalTarget: { authorizedDirectory: "/w", session: "s", paneId: "p", terminalId: "t" } } as AppInfo, busy: true })), /disabled=""[\s\S]*已选择：s \/ p/);
    } finally {
      if (prevWin) {
        Object.defineProperty(globalThis, "window", prevWin);
      } else {
        Reflect.deleteProperty(globalThis, "window");
      }
    }
    assert.match(herdrEmptyNotices({ searched: true, loading: false, sessions: 0, session: "", panes: 0 }).sessions ?? "", /没有找到 Herdr 会话/);

    assert.match(backgroundServiceLabel({ ok: true, registered: true, running: true, rssEnabled: true, notifyEnabled: true, notificationRoutingEnabled: true }), /后台服务运行中/);
    assert.equal(backgroundActionAllowed("disable", false, false, false), true);
    assert.equal(backgroundActionAllowed("enable", false, false, false), false);
    assert.match(notificationPermissionLabel({ helperConfigured: true, authorization: "authorized", message: "" }), /已允许/);

    const resState: ResidentServiceState = { ok: true, registered: false, running: false, compatible: true, label: "fix" };
    assert.equal(residentServiceLabel({ ...resState, ok: false }), "状态未确认");
    assert.match(renderToStaticMarkup(createElement(ResidentServicePanel, { status: resState, busy: true, refresh: async () => resState, setEnabled: async () => resState })), /disabled=""/);

    const ctxHtml = renderToStaticMarkup(createElement(ContextPanel, { controllerIdle: true, refreshToken: 0 }));
    assert.doesNotMatch(ctxHtml + JSON.stringify(contextOverview({ enabled: false } as never)), /整理|<details[^>]*open/);

    assert.match(telegramConnectionLabel(telegramUnavailable()), /常驻助手/);
    assert.equal(telegramConnectionLabel({ ...telegramUnavailable(), available: true, lastError: null, enabled: true, connection: "online" }), "Telegram 已连接");
    const uuid = "6f1c2a90-7b34-41d2-9abc-0d11e22f3344";
    const tgStatus: TelegramStatus = {
      ...telegramUnavailable(), available: true, tokenConfigured: true, enabled: true, connection: "online",
      botUsername: "serika_test_bot", owner: { userId: 42, chatId: 42, name: "Owner", threadId: uuid },
      activeThread: { threadId: uuid, title: "周末出行计划" }, autonomyEnabled: true, autonomyThreadBound: true,
    };
    assert.equal(telegramOwnerSummary(telegramUnavailable()), "");
    assert.equal(telegramOwnerSummary(tgStatus), "已绑定：Owner · 当前对话：周末出行计划");
    assert.equal(telegramOwnerSummary({ ...tgStatus, activeThread: { threadId: uuid, title: uuid } }), "已绑定：Owner · 当前对话：当前对话");
    const prevTgWin = (globalThis as { window?: unknown }).window;
    (globalThis as { window?: unknown }).window = { runloom: { telegramStatus: async () => tgStatus, setTelegramAutonomyEnabled: async () => tgStatus, selectThread: async () => {} } };
    try {
      const tgHtml = renderToStaticMarkup(createElement(TelegramPanel, { busy: false, initialStatus: tgStatus }));
      assert.match(tgHtml, /已绑定：Owner · 当前对话：周末出行计划/);
      assert.equal(tgHtml.includes(uuid), false);
      assert.match(tgHtml, /当前旧授权仅限原单条对话/);
      assert.match(tgHtml, /升级为切换对话通用/);
    } finally {
      (globalThis as { window?: unknown }).window = prevTgWin;
    }
    assert.equal(renderToStaticMarkup(createElement(RssPanel, { enabled: false, busy: false })), "");
    assert.match(renderToStaticMarkup(createElement(RssPanel, { enabled: true, busy: true })), /启用后台服务/);
    assert.equal(validPomodoroMinutes("25"), true);
    for (const invalid of ["0", "181", "-5", "abc", "", "12.5"]) assert.equal(validPomodoroMinutes(invalid), false);
    assert.deepEqual(formatPomodoroRemaining("2026-10-08T01:02:05.000Z", Date.parse("2026-10-08T01:00:00.000Z")), { seconds: 125, label: "02:05" });
    assert.deepEqual(formatPomodoroRemaining("2026-10-08T00:59:00.000Z", Date.parse("2026-10-08T01:00:00.000Z")), { seconds: 0, label: "00:00" });
    assert.deepEqual(formatPomodoroRemaining("not-a-date", Date.parse("2026-10-08T01:00:00.000Z")), { seconds: 0, label: "--:--" });
    assert.equal(renderToStaticMarkup(createElement(PomodoroCapsule, { enabled: false, busy: false })), "");
    const idleCapsule = renderToStaticMarkup(createElement(PomodoroCapsule, { enabled: true, busy: true, defaultOpen: true, output: "" }));
    assert.match(idleCapsule, /aria-label="番茄钟"/);
    assert.match(idleCapsule, /id="focus-minutes"/);
    assert.doesNotMatch(idleCapsule, /id="focus-minutes"[^>]*disabled/);
    const runningCapsule = renderToStaticMarkup(createElement(PomodoroCapsule, {
      enabled: true,
      defaultOpen: true,
      initialStatus: { state: "running", endsAt: new Date(Date.now() + 125_000).toISOString() },
    }));
    assert.match(runningCapsule, /role="timer"[^>]*aria-label="剩余专注时间"[\s\S]*<span>\d{2}:\d{2}<\/span>/);
    assert.match(runningCapsule, /取消计时/);
    assert.doesNotMatch(runningCapsule, /id="focus-minutes"/);
  });
});
