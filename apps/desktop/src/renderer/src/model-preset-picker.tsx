import React, { useState } from "react";
import type { AppInfo, InspectedModelPreset, ModelThinkingMode } from "../../shared/ui-contract.js";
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

function activePresetTitle(info: AppInfo, busy: boolean): string {
  if (busy) return "当前正在执行或等待确认，空闲后可切换模型预设";
  const active = info.models?.presets.find(item => item.id === info.models?.activePreset);
  if (!active) return `当前使用默认环境模型（${info.modelId ?? info.modelAlias}）；空闲时可切换预设`;
  return `${active.label} · ${active.modelId} · ${formatContextWindowLabel(active.contextWindowTokens)} · ${thinkingModeLabel(active.thinking)}`;
}

export function ModelPresetBadge({ info, busy, onError }: {
  info: AppInfo | null;
  busy: boolean;
  onError: (message: string) => void;
}) {
  const [saving, setSaving] = useState(false);
  const presets = info?.models?.presets;
  if (!info || !presets || presets.length === 0) {
    return <span className="serika-model-name" title="当前配置的模型；不代表本轮已联网验证">{info?.modelId ?? info?.modelAlias ?? "连接中"}</span>;
  }
  const activeId = info.models?.activePreset ?? "";
  const locked = busy || saving || !!info.runtimeRecovery || typeof window === "undefined" || !window.runloom.setModelPreset;
  const apply = async (nextValue: string) => {
    const presetId = nextValue || null;
    const expectedPresetId = info.models?.activePreset ?? null;
    if (presetId === expectedPresetId || locked) return;
    setSaving(true);
    try {
      await window.runloom.setModelPreset!({ presetId, expectedPresetId });
    } catch (cause) {
      onError(`模型预设未切换：${cause instanceof Error ? cause.message : String(cause)}`);
    } finally {
      setSaving(false);
    }
  };
  return (
    <select
      className="serika-model-select"
      aria-label="主对话模型预设"
      value={activeId}
      disabled={locked}
      title={activePresetTitle(info, busy || saving)}
      onChange={event => void apply(event.target.value)}
    >
      <option value="">默认环境模型</option>
      {presets.map(preset => (
        <option key={preset.id} value={preset.id} disabled={preset.credential === "missing"}>
          {presetOptionLabel(preset)}
        </option>
      ))}
    </select>
  );
}

export function ModelPresetSetting({ info, busy }: { info: AppInfo; busy: boolean }) {
  const [savingId, setSavingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const models = info.models;
  if (!models || models.presets.length === 0) return null;
  const unavailable = info.runtimeRecovery !== undefined || typeof window === "undefined" || !window.runloom.setModelPreset;
  const locked = busy || savingId !== null || unavailable;
  const select = async (presetId: string | null) => {
    const expectedPresetId = models.activePreset;
    if (presetId === expectedPresetId || locked) return;
    setSavingId(presetId ?? "__default__");
    setError(null);
    try {
      await window.runloom.setModelPreset!({ presetId, expectedPresetId });
    } catch (cause) {
      setError(`未切换：${cause instanceof Error ? cause.message : String(cause)}`);
    } finally {
      setSavingId(null);
    }
  };
  return (
    <>
      <h2 className="settings-section">主对话模型预设</h2>
      {busy ? <p className="settings-note" role="status">当前正在执行或整理，空闲后可切换主对话模型预设。</p> : null}
      {error ? <p className="error" role="alert">{error}</p> : null}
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
                className="ghost"
                disabled={locked || active || missingKey}
                aria-pressed={active}
                aria-label={active ? `当前使用 ${preset.label}` : `切换为 ${preset.label}`}
                onClick={() => void select(preset.id)}
              >
                {savingId === preset.id ? "正在切换…" : active ? "当前使用" : missingKey ? "缺少密钥" : "使用此预设"}
              </button>
            </div>
          );
        })}
        {models.activePreset !== null ? (
          <div className="settings-row" role="group">
            <span className="settings-row-copy">
              <strong>默认环境模型</strong>
              <small>回退到启动环境声明的默认模型，并关闭思考档位。</small>
            </span>
            <button
              type="button"
              className="ghost"
              disabled={locked}
              aria-label="切换回默认环境模型"
              onClick={() => void select(null)}
            >
              {savingId === "__default__" ? "正在切换…" : "恢复默认"}
            </button>
          </div>
        ) : null}
      </RowGroup>
      <p className="settings-note">API 密钥仅从本地可信环境文件读取，不会写入配置文件；后台压缩与记忆整理固定关闭思考。</p>
    </>
  );
}
