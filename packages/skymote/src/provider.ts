import { createProvider, type Provider } from "@earendil-works/pi-ai/models";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import { MAX_OUTPUT_TOKENS } from "./meter.ts";
import type { ProviderSetting } from "./provider-setting.ts";

export const PROVIDER_ID = "skymote.provider";
const APIS = { "openai-completions": openAICompletionsApi, "openai-responses": openAIResponsesApi, "anthropic-messages": anthropicMessagesApi, "google-generative-ai": googleGenerativeAIApi };

/** A model that is not on Workers AI. `key` reads the secret at each request, so a new one counts at once. */
export function providerOf({ api, url, context, reasoning, secret }: ProviderSetting, model: string, key: () => string | undefined): Provider {
  return createProvider({
    id: PROVIDER_ID, baseUrl: url, api: APIS[api]() as never,
    auth: { apiKey: { name: secret, resolve: async () => { const value = key(); if (!value) throw new Error(`The secret ${secret} has no value. Set it with \`skymote secrets set ${secret}\``); return { auth: { apiKey: value }, source: secret }; } } },
    // The cost is counted by our own meter.
    models: [{ id: model, name: model, api, provider: PROVIDER_ID, baseUrl: url, reasoning, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: context, maxTokens: Math.min(MAX_OUTPUT_TOKENS, context) }],
  });
}
