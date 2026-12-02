import assert from "node:assert/strict";
import { it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AppInfo } from "../../shared/ui-contract.js";
import { ModelPresetBadge } from "./model-preset-picker.js";
import { settingsRefreshNeedsRemount, settingsRouteForInitial } from "./personal/settings-model.js";

const baseInfo = {
  modelAlias: "command-code/cc-think",
  modelId: "deepseek/deepseek-v4.1-flash",
  thinking: "high",
  workspaceRoot: "/workspace",
  configPath: "/config.json",
  computer: { enabled: false, allowedBundleIds: [] },
  memory: { enabled: true, autoConsolidate: false },
  workTasks: true,
} as AppInfo;

it("gates preset selector on configured presets, idle state, credential readiness, and keeps failed switches mounted without leaking modelId", () => {
  assert.equal(settingsRouteForInitial("models"), "general");
  assert.equal(settingsRefreshNeedsRemount({ reason: "models", configurationError: "DEEPSEEK_API_KEY is required" }), false);
  assert.equal(settingsRefreshNeedsRemount({ reason: "models", configurationError: "halted", info: { runtimeRecovery: { state: "failed", message: "halted" } } }), true);

  const withoutPresets = renderToStaticMarkup(createElement(ModelPresetBadge, { info: baseInfo, busy: false, onError() {} }));
  assert.equal(withoutPresets.includes("<select"), false);

  const withPresets: AppInfo = {
    ...baseInfo,
    models: {
      activePreset: "cc-think",
      presets: [
        { id: "cc-think", label: "主力深度思考", provider: "command-code", modelId: "deepseek/deepseek-v4.1-pro", contextWindowTokens: 128_000, thinking: "high", credential: "present" },
        { id: "ds-missing", label: "备用直连", provider: "deepseek", modelId: "deepseek-chat", contextWindowTokens: 32_768, thinking: "on", credential: "missing" },
      ],
    },
  };
  const idleBadge = renderToStaticMarkup(createElement(ModelPresetBadge, { info: withPresets, busy: false, onError() {} }));
  assert.equal(idleBadge.includes("deepseek/deepseek-v4.1-pro"), false, "engineering modelId must not appear in main composer chrome");
  assert.match(idleBadge, /<option value="ds-missing" disabled=""/);

  const busyBadge = renderToStaticMarkup(createElement(ModelPresetBadge, { info: withPresets, busy: true, onError() {} }));
  assert.match(busyBadge, /^<select[^>]*disabled=""/);
});
