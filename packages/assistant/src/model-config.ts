import type { LanguageModel } from "ai";
import { createConfiguredModel } from "@serika/ai-sdk-adapter";
import { UNKNOWN_MODEL_CONTEXT_WINDOW_TOKENS, type ModelCapacityEvidence, type ModelContextWindow } from "./context-budget.js";
import type { ModelPurpose } from "./model-usage.js";

export const MODEL_PROVIDERS = ["command-code", "deepseek", "minimax-m3"] as const;
export type ModelProvider = (typeof MODEL_PROVIDERS)[number];

export const MODEL_THINKING_MODES = ["off", "on", "low", "medium", "high"] as const;
export type ModelThinkingMode = (typeof MODEL_THINKING_MODES)[number];

export interface ModelPreset {
  id: string;
  label?: string | undefined;
  provider: ModelProvider;
  modelId: string;
  contextWindowTokens: number;
  thinking?: ModelThinkingMode | undefined;
  supportsVision?: boolean | undefined;
}

export interface ModelsConfig {
  activePreset?: string | null | undefined;
  backgroundPreset?: string | null | undefined;
  presets: readonly ModelPreset[];
}

export interface InspectedModelPreset {
  id: string;
  label: string;
  provider: ModelProvider;
  modelId: string;
  contextWindowTokens: number;
  thinking: ModelThinkingMode;
  credential: "present" | "missing";
}

export interface InspectedModelsView {
  activePreset: string | null;
  presets: InspectedModelPreset[];
}

export interface ResolvedAssistantModel {
  modelAlias: string;
  modelId: string;
  model: Exclude<LanguageModel, string>;
  backgroundModel: Exclude<LanguageModel, string>;
  thinking: ModelThinkingMode;
  activePreset: ModelPreset | null;
}

const PROVIDER_DEFAULTS: Record<ModelProvider, {
  prefix: "COMMAND_CODE" | "DEEPSEEK" | "MINIMAX";
  modelId: string;
  baseURL: string;
  defaultAlias: string;
  aliasPrefix: string;
}> = {
  "command-code": {
    prefix: "COMMAND_CODE",
    modelId: "deepseek/deepseek-v4.1-flash",
    baseURL: "https://api.commandcode.ai/provider/v1",
    defaultAlias: "command-code/default",
    aliasPrefix: "command-code",
  },
  deepseek: {
    prefix: "DEEPSEEK",
    modelId: "deepseek-flash",
    baseURL: "https://api.deepseek.com",
    defaultAlias: "deepseek/default",
    aliasPrefix: "deepseek",
  },
  "minimax-m3": {
    prefix: "MINIMAX",
    modelId: "MiniMax-M3",
    baseURL: "https://api.minimax.io/v1",
    defaultAlias: "minimax/m3",
    aliasPrefix: "minimax",
  },
};

const presetAlias = (provider: ModelProvider, presetId?: string) =>
  presetId ? `${PROVIDER_DEFAULTS[provider].aliasPrefix}/${presetId}` : PROVIDER_DEFAULTS[provider].defaultAlias;
const isSupportedProvider = (value: string): value is ModelProvider => (MODEL_PROVIDERS as readonly string[]).includes(value);
const shouldUseMockModel = (env: NodeJS.ProcessEnv, preset: ModelPreset | undefined, useMock?: boolean) =>
  Boolean(useMock) || env.RUNLOOM_MODEL === "mock" || (preset === undefined && (env.RUNLOOM_MODEL ?? "mock") === "mock");

export function findActiveModelPreset(models?: ModelsConfig): ModelPreset | undefined {
  const activeId = models?.activePreset;
  if (activeId == null) return undefined;
  const preset = models?.presets.find(item => item.id === activeId);
  if (!preset) throw new Error(`Active model preset not found: ${activeId}`);
  return preset;
}

export function findBackgroundModelPreset(models?: ModelsConfig): ModelPreset | undefined {
  const backgroundId = models?.backgroundPreset;
  if (backgroundId == null) return undefined;
  const preset = models?.presets.find(item => item.id === backgroundId);
  if (!preset) throw new Error(`Background model preset not found: ${backgroundId}`);
  return preset;
}

export function inspectModelPresets(models: ModelsConfig | undefined, env: NodeJS.ProcessEnv = process.env): InspectedModelsView | undefined {
  if (!models) return undefined;
  return {
    activePreset: models.activePreset ?? null,
    presets: models.presets.map(preset => ({
      id: preset.id,
      label: preset.label?.trim() || preset.id,
      provider: preset.provider,
      modelId: preset.modelId,
      contextWindowTokens: preset.contextWindowTokens,
      thinking: preset.thinking ?? "off",
      credential: env[`${PROVIDER_DEFAULTS[preset.provider].prefix}_API_KEY`]?.trim() ? "present" : "missing",
    })),
  };
}

function buildThinkingConnection(provider: ModelProvider, modelId: string, thinking: ModelThinkingMode) {
  if (thinking === "off") {
    if (provider === "minimax-m3") return {};
    return {
      openaiCompatibleOptions: {
        thinking: { type: "disabled" },
        ...(provider === "command-code" && modelId.startsWith("deepseek/") ? { reasoningEffort: "off" } : {}),
      },
    };
  }
  const openaiCompatibleOptions: Record<string, string | boolean | { type: string }> = {
    ...(provider === "minimax-m3" ? {} : { thinking: { type: "enabled" } }),
    ...(thinking !== "on" ? { reasoningEffort: thinking } : {}),
  };
  return {
    ...(Object.keys(openaiCompatibleOptions).length > 0 ? { openaiCompatibleOptions } : {}),
    ...(provider !== "minimax-m3" ? { ensureActiveTurnReasoningContent: true } : {}),
  };
}

export interface ResolveModelContextWindowOptions {
  configured?: readonly ModelContextWindow[] | undefined;
  models?: ModelsConfig | undefined;
  activePreset?: Pick<ModelPreset, "modelId" | "contextWindowTokens"> | null | undefined;
}

export function resolveModelContextWindow(
  model: { provider: string; modelId: string },
  env: NodeJS.ProcessEnv,
  configuredOrOptions: readonly ModelContextWindow[] | ResolveModelContextWindowOptions = [],
): ModelCapacityEvidence {
  const options: ResolveModelContextWindowOptions = Array.isArray(configuredOrOptions)
    ? { configured: configuredOrOptions }
    : (configuredOrOptions as ResolveModelContextWindowOptions);
  const configured = options.configured ?? [];
  const activePreset = options.activePreset !== undefined ? options.activePreset : findActiveModelPreset(options.models);
  const identity = { provider: model.provider, modelId: model.modelId };
  if (activePreset && model.provider === "openai-compatible.chat" && model.modelId === activePreset.modelId) {
    return { ...identity, contextWindowTokens: activePreset.contextWindowTokens, source: "configuration" };
  }
  const mode = env.RUNLOOM_MODEL;
  const defaults = mode && isSupportedProvider(mode) ? PROVIDER_DEFAULTS[mode] : undefined;
  const configuredId = defaults ? env[`${defaults.prefix}_MODEL_ID`] ?? defaults.modelId : undefined;
  const raw = defaults && model.provider === "openai-compatible.chat" && configuredId === model.modelId
    ? env[`${defaults.prefix}_CONTEXT_WINDOW_TOKENS`]
    : undefined;
  if (raw !== undefined) {
    const tokens = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(tokens) || tokens <= 0) {
      throw new Error("模型窗口配置必须是正整数，请核对 CONTEXT_WINDOW_TOKENS；尚未发送请求。");
    }
    return { ...identity, contextWindowTokens: tokens, source: "environment" };
  }
  const found = configured.find(item => item.provider === model.provider && item.modelId === model.modelId);
  return {
    ...identity,
    contextWindowTokens: found?.contextWindowTokens ?? UNKNOWN_MODEL_CONTEXT_WINDOW_TOKENS,
    source: found ? "configuration" : "unverified_fallback",
  };
}

export function selectModelForPurpose(
  purpose: ModelPurpose | undefined,
  models: { model: LanguageModel; backgroundModel?: LanguageModel | undefined },
): LanguageModel {
  return (purpose === "memory_consolidation" || purpose === "context_compaction") && models.backgroundModel
    ? models.backgroundModel
    : models.model;
}

export function inspectCliModelConfig(
  env: NodeJS.ProcessEnv = process.env,
  models?: ModelsConfig,
  options?: { useMock?: boolean },
): { alias: string; modelId: string; credential: "present" | "missing" | "not_required"; error?: string } {
  let preset: ModelPreset | undefined;
  try { preset = findActiveModelPreset(models); }
  catch (error) {
    return { alias: String(models?.activePreset ?? "unknown"), modelId: "unknown", credential: "not_required", error: error instanceof Error ? error.message : String(error) };
  }
  if (shouldUseMockModel(env, preset, options?.useMock)) return { alias: "mock/default", modelId: "mock", credential: "not_required" };
  if (preset) {
    const { prefix } = PROVIDER_DEFAULTS[preset.provider];
    const credential = env[`${prefix}_API_KEY`]?.trim() ? "present" : "missing";
    return {
      alias: presetAlias(preset.provider, preset.id),
      modelId: preset.modelId,
      credential,
      ...(credential === "missing" ? { error: `${prefix}_API_KEY is required for model preset ${preset.id} (${preset.provider})` } : {}),
    };
  }
  const mode = env.RUNLOOM_MODEL ?? "mock";
  if (!isSupportedProvider(mode)) {
    return { alias: mode, modelId: "unknown", credential: "not_required", error: `Unsupported RUNLOOM_MODEL: ${mode}. Use mock, minimax-m3, deepseek or command-code` };
  }
  const defaults = PROVIDER_DEFAULTS[mode];
  const credential = env[`${defaults.prefix}_API_KEY`]?.trim() ? "present" : "missing";
  return {
    alias: presetAlias(mode),
    modelId: env[`${defaults.prefix}_MODEL_ID`] ?? defaults.modelId,
    credential,
    ...(credential === "missing" ? { error: `${defaults.prefix}_API_KEY is required when RUNLOOM_MODEL=${mode}` } : {}),
  };
}

export function resolveAssistantModel(
  createMockModel: () => LanguageModel,
  env: NodeJS.ProcessEnv = process.env,
  options?: { fetch?: typeof fetch; models?: ModelsConfig; disableThinking?: boolean; useMock?: boolean; includeBackground?: boolean },
): ResolvedAssistantModel {
  const includeBackground = options?.includeBackground ?? true;
  const preset = findActiveModelPreset(options?.models);
  const bgPreset = includeBackground ? findBackgroundModelPreset(options?.models) : undefined;
  if (shouldUseMockModel(env, preset, options?.useMock)) {
    const mock = createMockModel();
    if (typeof mock === "string") throw new Error("Mock model factory must return a LanguageModel object");
    return { modelAlias: "mock/default", modelId: mock.modelId ?? "mock", model: mock, backgroundModel: mock, thinking: "off", activePreset: null };
  }
  const provider: ModelProvider = preset ? preset.provider : (() => {
    const mode = env.RUNLOOM_MODEL ?? "mock";
    if (!isSupportedProvider(mode)) throw new Error(`Unsupported RUNLOOM_MODEL: ${mode}. Use mock, minimax-m3, deepseek or command-code`);
    return mode;
  })();
  const defaults = PROVIDER_DEFAULTS[provider];
  const apiKey = env[`${defaults.prefix}_API_KEY`]?.trim();
  if (!apiKey) {
    throw new Error(preset
      ? `${defaults.prefix}_API_KEY is required for model preset ${preset.id} (${provider})`
      : `${defaults.prefix}_API_KEY is required when RUNLOOM_MODEL=${provider}`);
  }
  const modelId = preset ? preset.modelId : env[`${defaults.prefix}_MODEL_ID`] ?? defaults.modelId;
  const baseURL = env[`${defaults.prefix}_BASE_URL`] ?? defaults.baseURL;
  const fetchOpts = options?.fetch ? { fetch: options.fetch } : undefined;
  const thinking: ModelThinkingMode = options?.disableThinking ? "off" : (preset?.thinking ?? "off");
  if (!includeBackground) {
    const model = createConfiguredModel({
      adapter: "openai-compatible", baseURL, modelId, apiKey, ...buildThinkingConnection(provider, modelId, thinking),
    }, fetchOpts);
    return { modelAlias: presetAlias(provider, preset?.id), modelId, model, backgroundModel: model, thinking, activePreset: preset ?? null };
  }
  const backgroundModel = bgPreset
    ? (() => {
        const bgDefaults = PROVIDER_DEFAULTS[bgPreset.provider];
        const bgApiKey = env[`${bgDefaults.prefix}_API_KEY`]?.trim();
        if (!bgApiKey) {
          throw new Error(`${bgDefaults.prefix}_API_KEY is required for background model preset ${bgPreset.id} (${bgPreset.provider})`);
        }
        const bgBaseURL = env[`${bgDefaults.prefix}_BASE_URL`] ?? bgDefaults.baseURL;
        return createConfiguredModel({
          adapter: "openai-compatible", baseURL: bgBaseURL, modelId: bgPreset.modelId, apiKey: bgApiKey, ...buildThinkingConnection(bgPreset.provider, bgPreset.modelId, "off"),
        }, fetchOpts);
      })()
    : createConfiguredModel({
        adapter: "openai-compatible", baseURL, modelId, apiKey, ...buildThinkingConnection(provider, modelId, "off"),
      }, fetchOpts);
  const model = !bgPreset && thinking === "off"
    ? backgroundModel
    : createConfiguredModel({
        adapter: "openai-compatible", baseURL, modelId, apiKey, ...buildThinkingConnection(provider, modelId, thinking),
      }, fetchOpts);
  return { modelAlias: presetAlias(provider, preset?.id), modelId, model, backgroundModel, thinking, activePreset: preset ?? null };
}

export function configureCliModel(
  createMockModel: () => LanguageModel,
  env: NodeJS.ProcessEnv = process.env,
  options?: { fetch?: typeof fetch; models?: ModelsConfig },
): { modelAlias: string; model: LanguageModel } {
  const { modelAlias, model } = resolveAssistantModel(createMockModel, env, options);
  return { modelAlias, model };
}
