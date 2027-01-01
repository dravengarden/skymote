/** The protocols of model providers. Most services speak the first one. */
export const PROTOCOLS = ["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"] as const;
/** Where a model is that is not on Workers AI, as the variable `PROVIDER` has it. */
export interface ProviderSetting {
  readonly api: (typeof PROTOCOLS)[number];
  readonly url: string;
  /** Name of the secret with the key. */
  readonly secret: string;
  /** How many tokens the model can read. */
  readonly context: number;
  readonly reasoning: boolean;
}
