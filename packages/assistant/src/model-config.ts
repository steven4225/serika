import {
  defaultSettingsMiddleware,
  wrapLanguageModel,
  type JSONValue,
  type LanguageModel,
  type LanguageModelMiddleware,
} from "ai";
import { createConfiguredModel } from "@serika/ai-sdk-adapter";
import { UNKNOWN_MODEL_CONTEXT_WINDOW_TOKENS, type ModelCapacityEvidence, type ModelContextWindow } from "./context-budget.js";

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
}

export interface ModelsConfig {
  activePreset?: string | null | undefined;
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

function providerPrefix(provider: ModelProvider): "COMMAND_CODE" | "DEEPSEEK" | "MINIMAX" {
  return provider === "command-code" ? "COMMAND_CODE" : provider === "deepseek" ? "DEEPSEEK" : "MINIMAX";
}

function defaultModelId(provider: ModelProvider): string {
  return provider === "command-code" ? "deepseek/deepseek-v4.1-flash" : provider === "deepseek" ? "deepseek-flash" : "MiniMax-M3";
}

function defaultBaseUrl(provider: ModelProvider): string {
  return provider === "command-code"
    ? "https://api.commandcode.ai/provider/v1"
    : provider === "deepseek"
      ? "https://api.deepseek.com"
      : "https://api.minimax.io/v1";
}

function presetAlias(provider: ModelProvider, presetId?: string): string {
  if (presetId) return `${provider === "minimax-m3" ? "minimax" : provider}/${presetId}`;
  return provider === "command-code" ? "command-code/default" : provider === "deepseek" ? "deepseek/default" : "minimax/m3";
}

function isSupportedProvider(value: string): value is ModelProvider {
  return (MODEL_PROVIDERS as readonly string[]).includes(value);
}

export function findActiveModelPreset(models?: ModelsConfig): ModelPreset | undefined {
  const activeId = models?.activePreset;
  if (activeId === undefined || activeId === null) return undefined;
  const preset = models?.presets.find(item => item.id === activeId);
  if (!preset) throw new Error(`Active model preset not found: ${activeId}`);
  return preset;
}

export function inspectModelPresets(
  models: ModelsConfig | undefined,
  env: NodeJS.ProcessEnv = process.env,
): InspectedModelsView | undefined {
  if (!models) return undefined;
  return {
    activePreset: models.activePreset ?? null,
    presets: models.presets.map(preset => {
      const prefix = providerPrefix(preset.provider);
      return {
        id: preset.id,
        label: preset.label?.trim() || preset.id,
        provider: preset.provider,
        modelId: preset.modelId,
        contextWindowTokens: preset.contextWindowTokens,
        thinking: preset.thinking ?? "off",
        credential: env[`${prefix}_API_KEY`]?.trim() ? "present" : "missing",
      };
    }),
  };
}

const ensureActiveTurnReasoningContent: LanguageModelMiddleware = {
  specificationVersion: "v4",
  transformParams: async ({ params }) => {
    const compatible = (params.providerOptions?.openaiCompatible ?? undefined) as Record<string, unknown> | undefined;
    const thinkingOption = compatible?.thinking as { type?: unknown } | undefined;
    if (thinkingOption?.type !== "enabled") return params;
    let lastUserIndex = -1;
    for (let i = params.prompt.length - 1; i >= 0; i -= 1) {
      if (params.prompt[i]?.role === "user") { lastUserIndex = i; break; }
    }
    let changed = false;
    const prompt = params.prompt.map((message, index) => {
      if (index <= lastUserIndex || message.role !== "assistant") return message;
      const hasReasoning = message.content.some(part => part.type === "reasoning" && part.text.length > 0);
      if (hasReasoning) return message;
      const existing = (message.providerOptions?.openaiCompatible ?? undefined) as Record<string, JSONValue> | undefined;
      if (existing && "reasoning_content" in existing) return message;
      changed = true;
      return {
        ...message,
        providerOptions: {
          ...message.providerOptions,
          openaiCompatible: { ...existing, reasoning_content: "" },
        },
      };
    });
    return changed ? { ...params, prompt } : params;
  },
};

function wrapModelThinking(
  baseModel: Exclude<LanguageModel, string>,
  provider: ModelProvider,
  modelId: string,
  thinking: ModelThinkingMode,
): Exclude<LanguageModel, string> {
  if (thinking === "off") {
    if (provider === "minimax-m3") return baseModel;
    return wrapLanguageModel({
      model: baseModel,
      middleware: defaultSettingsMiddleware({
        settings: {
          providerOptions: {
            openaiCompatible: {
              thinking: { type: "disabled" },
              // Command Code's DeepSeek route ignores thinking alone and uses "off", not "none".
              ...(provider === "command-code" && modelId.startsWith("deepseek/") ? { reasoningEffort: "off" } : {}),
            },
          },
        },
      }),
    });
  }
  const openaiCompatible: Record<string, JSONValue> = {
    ...(provider === "minimax-m3" ? {} : { thinking: { type: "enabled" } }),
    ...(thinking !== "on" ? { reasoningEffort: thinking } : {}),
  };
  if (Object.keys(openaiCompatible).length === 0) return baseModel;
  return wrapLanguageModel({
    model: baseModel,
    middleware: [
      defaultSettingsMiddleware({ settings: { providerOptions: { openaiCompatible } } }),
      ensureActiveTurnReasoningContent,
    ],
  });
}

function shouldUseMockModel(env: NodeJS.ProcessEnv, preset: ModelPreset | undefined): boolean {
  if (env.RUNLOOM_MODEL === "mock") return true;
  if (env.RUNLOOM_DESKTOP_TEST === "1" && !env.RUNLOOM_MODEL) return true;
  return preset === undefined && (env.RUNLOOM_MODEL ?? "mock") === "mock";
}

/** Capacity is operator-declared and exact-model-bound; aliases never imply a window. */
export function resolveModelContextWindow(
  model: { provider: string; modelId: string },
  env: NodeJS.ProcessEnv,
  configured: readonly ModelContextWindow[] = [],
  activePreset?: Pick<ModelPreset, "modelId" | "contextWindowTokens"> | null,
): ModelCapacityEvidence {
  const identity = { provider: model.provider, modelId: model.modelId };
  if (activePreset && model.provider === "openai-compatible.chat" && model.modelId === activePreset.modelId) {
    return { ...identity, contextWindowTokens: activePreset.contextWindowTokens, source: "configuration" };
  }
  const mode = env.RUNLOOM_MODEL;
  const prefix = mode && isSupportedProvider(mode) ? providerPrefix(mode) : undefined;
  const configuredId = mode && isSupportedProvider(mode) && prefix ? env[`${prefix}_MODEL_ID`] ?? defaultModelId(mode) : undefined;
  // configureCliModel creates only this exact adapter provider. A foreign
  // provider may use the same model ID; its capacity must not inherit this env.
  const raw = prefix && model.provider === "openai-compatible.chat" && configuredId === model.modelId ? env[`${prefix}_CONTEXT_WINDOW_TOKENS`] : undefined;
  if (raw !== undefined) {
    const tokens = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(tokens) || tokens <= 0) throw new Error("模型窗口配置必须是正整数，请核对 CONTEXT_WINDOW_TOKENS；尚未发送请求。");
    return { ...identity, contextWindowTokens: tokens, source: "environment" };
  }
  const found = configured.find(item => item.provider === model.provider && item.modelId === model.modelId);
  return {
    ...identity,
    contextWindowTokens: found?.contextWindowTokens ?? UNKNOWN_MODEL_CONTEXT_WINDOW_TOKENS,
    source: found ? "configuration" : "unverified_fallback",
  };
}

export function inspectCliModelConfig(
  env: NodeJS.ProcessEnv = process.env,
  models?: ModelsConfig,
): {
  alias: string;
  modelId: string;
  credential: "present" | "missing" | "not_required";
  error?: string;
} {
  let preset: ModelPreset | undefined;
  try {
    preset = findActiveModelPreset(models);
  } catch (error) {
    return { alias: String(models?.activePreset ?? "unknown"), modelId: "unknown", credential: "not_required", error: error instanceof Error ? error.message : String(error) };
  }
  if (shouldUseMockModel(env, preset)) {
    return { alias: "mock/default", modelId: "mock", credential: "not_required" };
  }
  if (preset) {
    const prefix = providerPrefix(preset.provider);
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
  const prefix = providerPrefix(mode);
  const credential = env[`${prefix}_API_KEY`]?.trim() ? "present" : "missing";
  return {
    alias: presetAlias(mode),
    modelId: env[`${prefix}_MODEL_ID`] ?? defaultModelId(mode),
    credential,
    ...(credential === "missing" ? { error: `${prefix}_API_KEY is required when RUNLOOM_MODEL=${mode}` } : {}),
  };
}

export function resolveAssistantModel(
  createMockModel: () => LanguageModel,
  env: NodeJS.ProcessEnv = process.env,
  options?: { fetch?: typeof fetch; models?: ModelsConfig; disableThinking?: boolean },
): ResolvedAssistantModel {
  const preset = findActiveModelPreset(options?.models);
  if (shouldUseMockModel(env, preset)) {
    const mock = createMockModel();
    if (typeof mock === "string") throw new Error("Mock model factory must return a LanguageModel object");
    return { modelAlias: "mock/default", modelId: mock.modelId ?? "mock", model: mock, backgroundModel: mock, thinking: "off", activePreset: null };
  }
  const provider: ModelProvider = preset ? preset.provider : (() => {
    const mode = env.RUNLOOM_MODEL ?? "mock";
    if (!isSupportedProvider(mode)) {
      throw new Error(`Unsupported RUNLOOM_MODEL: ${mode}. Use mock, minimax-m3, deepseek or command-code`);
    }
    return mode;
  })();
  const prefix = providerPrefix(provider);
  const apiKey = env[`${prefix}_API_KEY`]?.trim();
  if (!apiKey) {
    throw new Error(preset
      ? `${prefix}_API_KEY is required for model preset ${preset.id} (${provider})`
      : `${prefix}_API_KEY is required when RUNLOOM_MODEL=${provider}`);
  }
  const modelId = preset ? preset.modelId : env[`${prefix}_MODEL_ID`] ?? defaultModelId(provider);
  const baseModel = createConfiguredModel({
    adapter: "openai-compatible",
    baseURL: env[`${prefix}_BASE_URL`] ?? defaultBaseUrl(provider),
    modelId,
    apiKey,
  }, options?.fetch ? { fetch: options.fetch } : undefined);
  const thinking: ModelThinkingMode = options?.disableThinking ? "off" : (preset?.thinking ?? "off");
  const backgroundModel = wrapModelThinking(baseModel, provider, modelId, "off");
  const model = thinking === "off" ? backgroundModel : wrapModelThinking(baseModel, provider, modelId, thinking);
  return {
    modelAlias: presetAlias(provider, preset?.id),
    modelId,
    model,
    backgroundModel,
    thinking,
    activePreset: preset ?? null,
  };
}

/** Shared CLI/TUI and worker selection; each entry retains its own mock behavior. */
export function configureCliModel(
  createMockModel: () => LanguageModel,
  env: NodeJS.ProcessEnv = process.env,
  options?: { fetch?: typeof fetch; models?: ModelsConfig; disableThinking?: boolean },
): { modelAlias: string; model: LanguageModel } {
  const { modelAlias, model } = resolveAssistantModel(createMockModel, env, options);
  return { modelAlias, model };
}
