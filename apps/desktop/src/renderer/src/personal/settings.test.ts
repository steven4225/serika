import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AppInfo } from "../../../shared/ui-contract.js";
import { backLabel, dashboardTabForDetail, pagesAfterOpen } from "./layout.js";
import { modulesForSettingsRoute, SETTINGS_ROUTES, settingsRefreshNeedsRemount, settingsRouteForModule, readRecordedCallsWhenActive, readWhenHostReady, recordedCallLabel, recordedCallView, SETTINGS_HOST_RETRY_MS, settingsCopy, settingsRouteForInitial, takeHostRead } from "./settings-model.js";
import { SettingsFrame, SettingsHome } from "./settings.js";
import { readAppSource } from "../../test-support/app-source.js";

const render = (element: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(element);
const info = {
  workspaceRoot: "/workspace/serika",
  computer: { enabled: true, allowedBundleIds: ["com.example.Editor"] },
  modules: [
    { id: "read-file", enabled: true },
    { id: "memory", enabled: true },
    { id: "web", enabled: false },
  ],
} as AppInfo;

it("settings home is a grouped push list and keeps engineering ids off the chrome", () => {
  const html = render(createElement(SettingsFrame, { route: "home", back: { label: backLabel([]), onBack() {} } }, createElement(SettingsHome, { info, busy: false, onOpen() {} })));
  assert.match(html, /aria-label="回到手札"/);
  assert.match(html, /<h1 tabindex="-1">设置<\/h1>/);
  assert.match(html, /外观、偏好和应用信息/);
  for (const title of ["连接应用", "文件与网页", "电脑控制", "技能", "Telegram", "通用", "记忆设置", "通知与后台", "高级", "快捷键", "关于"]) assert.match(html, new RegExp(title));
  assert.doesNotMatch(html, /执行记录与用量|本地使用，无需订阅|云电脑|入会提醒|退出登录未配置|已开启 \d+ 项/);
  assert.doesNotMatch(html, /月度用量|立即重置|剩余 未报告|重置日 未配置|订阅未配置|近期保留记录|已记录 \d+ 次/);
  assert.doesNotMatch(html, /aria-label="助手设置"|personal-settings-nav|>模块<|>执行记录<|>上下文</);
  assert.doesNotMatch(html, /mem_|read-file|pomodoro|todoist/);
});

it("a settings row pushes a detail whose back control returns to settings home", () => {
  const stack = pagesAfterOpen({ stack: [], current: { tab: "settings", route: "home" }, next: { tab: "settings", route: "connectors" }, fresh: false });
  assert.equal(backLabel([]), "回到手札");
  assert.equal(backLabel(stack), "返回设置");
  assert.equal(settingsCopy("connectors").title, "连接应用");
  const html = render(createElement(SettingsFrame, { route: "connectors", back: { label: backLabel(stack), onBack() {} } }, createElement("p", null, "连接详情")));
  assert.match(html, /aria-label="返回设置"/);
  assert.match(html, /<h1 tabindex="-1">连接应用<\/h1>/);
  assert.doesNotMatch(html, /回到手札/);
});

it("call counts exclude pre-dispatch cancellation and mark a dropped journal as retained", () => {
  assert.deepEqual(recordedCallView(undefined), { recordedCalls: null, incomplete: false });
  assert.equal(recordedCallLabel(recordedCallView(undefined)), null);
  const mixed = recordedCallView({
    calls: [{ status: "returned" }, { status: "not_dispatched" }, { status: "failed" }, { status: "cancelled" }],
    droppedCount: 0,
  });
  assert.deepEqual(mixed, { recordedCalls: 3, incomplete: false });
  assert.equal(recordedCallLabel(mixed), "已记录 3 次模型调用");
  const dropped = recordedCallView({
    calls: [{ status: "returned" }, { status: "not_dispatched" }],
    droppedCount: 4,
  });
  assert.deepEqual(dropped, { recordedCalls: 1, incomplete: true });
  assert.equal(recordedCallLabel(dropped), "近期保留记录 · 1 次调用");
  assert.doesNotMatch(recordedCallLabel(dropped) ?? "", /已记录 2|4 次模型调用/);
});

it("a host that becomes ready 300ms late still yields a selectable preset, and a late failure stays stale", async () => {
  assert.equal(SETTINGS_HOST_RETRY_MS, 300);
  let ready = false;
  let reads = 0;
  let releaseWait: (() => void) | null = null;
  const waiting = readWhenHostReady({
    hostReady: () => ready,
    isCurrent: () => true,
    retryMs: SETTINGS_HOST_RETRY_MS,
    wait: () => new Promise(resolve => { releaseWait = resolve; }),
    read: async () => {
      reads += 1;
      return { ok: true as const, value: { mode: "long-task" as const } };
    },
  });
  assert.equal(reads, 0);
  assert.equal(typeof releaseWait, "function");
  ready = true;
  releaseWait!();
  const readyResult = await waiting;
  assert.equal(reads, 1);
  assert.deepEqual(readyResult, { status: "ready", value: { mode: "long-task" } });
  const applied = takeHostRead(1, 1, readyResult);
  assert.equal(applied?.status, "ready");
  assert.equal(takeHostRead(1, 2, { status: "unavailable" }), null);

  let attempt = 0;
  let releaseRetry: (() => void) | null = null;
  const retried = readWhenHostReady({
    hostReady: () => true,
    isCurrent: () => true,
    maxAttempts: 3,
    wait: () => new Promise(resolve => { releaseRetry = resolve; }),
    read: async () => {
      attempt += 1;
      if (attempt === 1) throw new Error("ipc not registered");
      return { ok: true as const, value: { mode: "daily" as const } };
    },
  });
  await Promise.resolve();
  assert.equal(attempt, 1);
  releaseRetry!();
  const afterRetry = await retried;
  assert.deepEqual(afterRetry, { status: "ready", value: { mode: "daily" } });

  let current = true;
  let releaseStale: ((value: { ok: true; value: { mode: "daily" } }) => void) | null = null;
  const stale = readWhenHostReady({
    hostReady: () => true,
    isCurrent: () => current,
    read: () => new Promise(resolve => { releaseStale = resolve; }),
  });
  current = false;
  releaseStale!({ ok: true, value: { mode: "daily" } });
  assert.deepEqual(await stale, { status: "stale" });
  assert.equal(takeHostRead(1, 2, { status: "ready", value: { mode: "daily" } }), null);
});

it("recorded calls refresh only while settings usage is active and ignore a late page", async () => {
  let reads = 0;
  const hidden = await readRecordedCallsWhenActive({
    active: () => false,
    isCurrent: () => true,
    read: async () => { reads += 1; return { calls: [{ status: "returned" }], droppedCount: 0 }; },
  });
  assert.equal(hidden.status, "inactive");
  assert.equal(reads, 0);

  let current = true;
  let releasePage: ((page: { calls: { status: string }[]; droppedCount: number }) => void) | null = null;
  const late = readRecordedCallsWhenActive({
    active: () => true,
    isCurrent: () => current,
    read: () => new Promise(resolve => { releasePage = resolve; }),
  });
  current = false;
  releasePage!({ calls: [{ status: "returned" }, { status: "returned" }], droppedCount: 0 });
  assert.deepEqual(await late, { status: "stale" });

  const opened = await readRecordedCallsWhenActive({
    active: () => true,
    isCurrent: () => true,
    read: async () => ({ calls: [{ status: "returned" }, { status: "not_dispatched" }], droppedCount: 2 }),
  });
  assert.equal(opened.status, "ready");
  assert.equal(opened.status === "ready" ? recordedCallLabel(opened.view) : null, "近期保留记录 · 1 次调用");
});

it("opening settings stays on the gear and does not select the persona pill", async () => {
  assert.equal(dashboardTabForDetail("settings"), "设置");
  assert.equal(dashboardTabForDetail("persona"), null);
  assert.notEqual(dashboardTabForDetail("settings"), "serika");
  assert.equal(settingsRouteForInitial(false), "home");
  assert.equal(settingsRouteForInitial("modules"), "advanced");
  assert.equal(settingsRouteForInitial("context"), "context");
  const app = await readAppSource();
  const settings = await readFile(new URL("./settings.tsx", import.meta.url), "utf8");
  assert.match(app, /\["手札", "任务", "记忆"\]/);
  assert.match(app, /onClick=\{\(\) => openSettings\("home", true\)\}/);
  assert.doesNotMatch(app, /openDetails\("persona"\)/);
  assert.match(app, /title="执行记录与用量"[^\n]*onOpen=\{\(\) => openDetails\("records"\)\}/);
  assert.doesNotMatch(settings, /window\.runloom\.listRuns\(/);
  assert.doesNotMatch(settings, /useEffect\(\(\) => \{ void load\(\); \}, \[\]\)/);
  assert.doesNotMatch(settings, /月度用量|订阅未配置/);
  assert.doesNotMatch(app, /openDetails\("modules"\)|personal-settings-nav/);
});

it("every capability switch and permission control belongs to exactly one settings page", async () => {
  const ids = ["pomodoro", "read-file", "memory", "checkpoint", "task", "todoist", "terminal", "shell", "web", "computer"];
  const modules = ids.map(id => ({ id, enabled: false }));
  for (const id of ids) {
    const pages = SETTINGS_ROUTES.filter(route => modulesForSettingsRoute(route, modules).some(module => module.id === id));
    assert.deepEqual(pages, [settingsRouteForModule(id)], `${id} must appear on one page only`);
  }
  assert.equal(settingsRouteForModule("unknown-capability"), "advanced");
  const app = await readAppSource();
  for (const control of ["DirectorySettings", "ProjectSelection", "AutonomySetting", "ComputerConnectionSetting", "HerdrTargetSetting"]) {
    assert.equal(app.match(new RegExp(`<${control} `, "g"))?.length, 1, `${control} must be rendered on one page only`);
  }
});

it("a settings save that applied keeps the page mounted and the user on the same category", async () => {
  assert.equal(settingsRefreshNeedsRemount({}), true, "a thread or workspace change still remounts");
  assert.equal(settingsRefreshNeedsRemount({ reason: "modules" }), false);
  assert.equal(settingsRefreshNeedsRemount({ reason: "directories" }), false);
  assert.equal(settingsRefreshNeedsRemount({ reason: "modules", configurationError: "TODOIST_API_TOKEN 未设置" }), true);
  const app = await readAppSource();
  assert.match(app, /if \(settingsRefreshNeedsRemount\(message\)\) setIdentityGeneration/);
});

it("settings scroll children do not flex-shrink and base button exclusions use zero-specificity :where", async () => {
  const css = await readFile(new URL("./settings.css", import.meta.url), "utf8");
  assert.match(css, /\.personal-settings-body > \*[\s\S]*?\{\s*flex-shrink:\s*0;\s*\}/);
  assert.match(css, /\.settings-group\s*\{[^}]*flex-shrink:\s*0;/);
  assert.doesNotMatch(css, /button:not\(/);
  assert.match(css, /button:where\(:not\(/);
});
