import React, { useState } from "react";
import type { AppInfo, InspectedModelPreset, ModelThinkingMode } from "../../shared/ui-contract.js";
import { FailureAlert } from "./failure-notice.js";
import { RowGroup } from "./personal/settings-rows.js";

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

function activePresetTitle(info: AppInfo, locked: boolean): string {
  if (locked) return "当前正在执行或等待确认，空闲后可切换模型预设";
  const active = info.models?.presets.find(item => item.id === info.models?.activePreset);
  if (!active) return "当前使用默认模型；空闲时可选择模型预设";
  return `${active.label} · ${formatContextWindowLabel(active.contextWindowTokens)} · ${thinkingModeLabel(active.thinking)}`;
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

export function ModelPresetBadge({ info, busy, onError }: {
  info: AppInfo | null;
  busy: boolean;
  onError: (message: string) => void;
}) {
  const { locked, savingId, selectPreset } = useModelPresetSwitch(info, busy, message => onError(`模型预设未切换：${message}`));
  const presets = info?.models?.presets;
  if (!info || !presets || presets.length === 0) {
    return <span className="serika-model-name" title="当前配置的模型；不代表本轮已联网验证">{info?.modelId ?? info?.modelAlias ?? "连接中"}</span>;
  }
  const activeId = info.models?.activePreset ?? "";
  return (
    <select
      className="serika-model-select"
      aria-label="主对话模型预设"
      value={activeId}
      disabled={locked}
      title={activePresetTitle(info, busy || savingId !== null)}
      onChange={event => void selectPreset(event.target.value)}
    >
      {activeId === "" ? <option value="" disabled>选择模型预设…</option> : null}
      {presets.map(preset => (
        <option key={preset.id} value={preset.id} disabled={preset.credential === "missing"}>
          {presetOptionLabel(preset)}
        </option>
      ))}
    </select>
  );
}

export function ModelPresetSetting({ info, busy }: { info: AppInfo; busy: boolean }) {
  const [error, setError] = useState<string | null>(null);
  const { locked, savingId, selectPreset } = useModelPresetSwitch(info, busy, message => setError(`未切换：${message}`));
  const models = info.models;
  if (!models || models.presets.length === 0) return null;
  return (
    <>
      <h2 className="settings-section">主对话模型预设</h2>
      {busy ? <p className="settings-note" role="status">当前正在执行或整理，空闲后可切换主对话模型预设。</p> : null}
      <RowGroup label="主对话模型预设">
        {models.presets.map(preset => {
          const active = models.activePreset === preset.id;
          const missingKey = preset.credential === "missing";
          return (
            <div className="settings-row" role="group" key={preset.id}>
              <span className="settings-row-copy">
                <strong>{preset.label}</strong>
                <small>
                  {formatContextWindowLabel(preset.contextWindowTokens)} · {thinkingModeLabel(preset.thinking)} · {missingKey ? "未在可信环境文件配置密钥" : "密钥已就绪"}
                </small>
                <details className="capability-technical">
                  <summary>技术详情</summary>
                  <p><code>{preset.provider} · {preset.modelId}</code></p>
                </details>
              </span>
              <button
                type="button"
                className="btn-secondary"
                disabled={locked || active || missingKey}
                aria-pressed={active}
                aria-label={active ? `当前使用 ${preset.label}` : `切换为 ${preset.label}`}
                onClick={() => { setError(null); void selectPreset(preset.id); }}
              >
                {savingId === preset.id ? "正在切换…" : active ? "当前使用" : missingKey ? "缺少密钥" : "使用此预设"}
              </button>
            </div>
          );
        })}
      </RowGroup>
      {error ? <FailureAlert text={error} /> : null}
      <p className="settings-note">API 密钥仅从本地可信环境文件读取，不会写入配置文件；后台压缩与记忆整理固定关闭思考。</p>
    </>
  );
}
