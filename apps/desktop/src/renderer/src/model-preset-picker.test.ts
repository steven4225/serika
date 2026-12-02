import assert from "node:assert/strict";
import { it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { AppInfo } from "../../shared/ui-contract.js";
import { ModelPresetBadge, presetOptionLabel } from "./model-preset-picker.js";
import { SettingsGeneral } from "./personal/settings.js";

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

it("preserves legacy model span when no presets exist and renders idle-locked preset selector without engineering IDs in main labels", () => {
  const legacyHtml = renderToStaticMarkup(createElement(ModelPresetBadge, { info: baseInfo, busy: false, onError() {} }));
  assert.match(legacyHtml, /<span class="serika-model-name"/);
  assert.doesNotMatch(legacyHtml, /<select/);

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
  assert.equal(presetOptionLabel(withPresets.models!.presets[0]!), "主力深度思考 · 思考：高");
  assert.equal(presetOptionLabel(withPresets.models!.presets[1]!), "备用直连 · 思考：开 · 未配置密钥");

  const busyBadge = renderToStaticMarkup(createElement(ModelPresetBadge, { info: withPresets, busy: true, onError() {} }));
  assert.match(busyBadge, /<select[^>]*class="serika-model-select"[^>]*disabled=""/);
  assert.match(busyBadge, /<option value="ds-missing" disabled="">备用直连 · 思考：开 · 未配置密钥<\/option>/);

  const settingsHtml = renderToStaticMarkup(createElement(SettingsGeneral, { info: withPresets, appearance: "light", busy: false, onAppearance() {} }));
  assert.match(settingsHtml, /主对话模型预设/);
  assert.match(settingsHtml, /128K 窗口 · 思考：高 · 密钥已就绪/);
  assert.match(settingsHtml, /32K 窗口 · 思考：开 · 未在可信环境文件配置密钥/);
  assert.match(settingsHtml, /<details class="capability-technical"><summary>技术详情<\/summary><p><code>command-code · deepseek\/deepseek-v4\.1-pro<\/code><\/p><\/details>/);
});
