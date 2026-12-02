import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import {
  defaultSettingsMiddleware,
  wrapLanguageModel,
  type JSONValue,
  type LanguageModel,
  type LanguageModelMiddleware,
} from "ai";
import { AgentError } from "@serika/core";

export interface ModelConnectionConfig {
  adapter: "openai-compatible";
  baseURL: string;
  modelId: string;
  apiKey?: string;
  openaiCompatibleOptions?: Record<string, JSONValue>;
  ensureActiveTurnReasoningContent?: boolean;
}

const activeTurnReasoningContentMiddleware: LanguageModelMiddleware = {
  specificationVersion: "v4",
  transformParams: async ({ params }) => {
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

function invalidConfig(message: string): AgentError {
  return new AgentError({
    code: "INVALID_REQUEST",
    message,
    retryable: false,
    phase: "runtime",
  });
}

/**
 * Create a model for an OpenAI Chat Completions-compatible endpoint.
 *
 * This is deliberately a pure configuration boundary: it does not read
 * environment variables, register the model, or probe the remote service.
 */
export function createConfiguredModel(
  config: ModelConnectionConfig,
  options?: { fetch?: typeof fetch },
): Exclude<LanguageModel, string> {
  if (typeof config !== "object" || config === null) {
    throw invalidConfig("Model connection config must be an object");
  }

  if (config.adapter !== "openai-compatible") {
    throw invalidConfig("Model connection adapter must be openai-compatible");
  }

  if (typeof config.baseURL !== "string") {
    throw invalidConfig("Model connection baseURL must be a string");
  }
  const baseURL = config.baseURL.trim();
  if (baseURL.length === 0) {
    throw invalidConfig("Model connection baseURL must not be empty");
  }
  let parsedURL: URL;
  try {
    parsedURL = new URL(baseURL);
  } catch (error) {
    throw new AgentError(
      {
        code: "INVALID_REQUEST",
        message: "Model connection baseURL must be a valid URL",
        retryable: false,
        phase: "runtime",
      },
      { cause: error },
    );
  }
  if (parsedURL.protocol !== "http:" && parsedURL.protocol !== "https:") {
    throw invalidConfig("Model connection baseURL must use http or https");
  }

  if (typeof config.modelId !== "string") {
    throw invalidConfig("Model connection modelId must be a string");
  }
  const modelId = config.modelId.trim();
  if (modelId.length === 0) {
    throw invalidConfig("Model connection modelId must not be empty");
  }

  if (config.apiKey !== undefined && typeof config.apiKey !== "string") {
    throw invalidConfig("Model connection apiKey must be a string");
  }
  const apiKey = config.apiKey?.trim();

  const provider = createOpenAICompatible({
    name: "openai-compatible",
    baseURL,
    includeUsage: true,
    ...(apiKey ? { apiKey } : {}),
    ...(options?.fetch ? { fetch: options.fetch } : {}),
  });

  const baseModel = provider.chatModel(modelId);
  const middlewares: LanguageModelMiddleware[] = [];
  if (config.openaiCompatibleOptions && Object.keys(config.openaiCompatibleOptions).length > 0) {
    middlewares.push(defaultSettingsMiddleware({
      settings: { providerOptions: { openaiCompatible: config.openaiCompatibleOptions } },
    }));
  }
  if (config.ensureActiveTurnReasoningContent) {
    middlewares.push(activeTurnReasoningContentMiddleware);
  }
  return middlewares.length > 0 ? wrapLanguageModel({ model: baseModel, middleware: middlewares }) : baseModel;
}
