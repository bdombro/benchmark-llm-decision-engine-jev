import { placeholderPrice, type ProviderBaseOptions } from "./provider-base";
import { GEMINI_DECISION_PRICE_URL, GeminiDecisionProvider } from "./providers/provider-gemini-decision";
import { FLASH_LITE_PRICE_URL, GeminiFlashLiteProvider } from "./providers/provider-gemini-flash-lite";
import { JEV_PRICE_URL, JevProvider } from "./providers/provider-jev";
import { OPENAI_PRICE_URL, OpenAIDecisionsProvider } from "./providers/provider-openai-decisions";
import { BASELINE_ID, PROVIDER_IDS, type PromptVariant, type Provider, type ProviderId } from "./types";

export { GeminiFlashLiteProvider, JevProvider, OpenAIDecisionsProvider, GeminiDecisionProvider };

const PROVIDER_ENV_KEY: Record<ProviderId, string> = {
  [BASELINE_ID]: "GEMINI_API_KEY",
  jev: "JEV_API_KEY",
  "openai-decisions": "OPENAI_API_KEY",
  "gemini-decision": "GEMINI_API_KEY",
};

/** Configuration required to instantiate real contenders. */
export interface ProviderConfiguration {
  /** TypeSafe key from `JEV_API_KEY`; absent keys cause saved configuration failures. */
  jevApiKey: string | null;
  /** OpenAI key from `OPENAI_API_KEY`; absent keys cause saved configuration failures. */
  openAiApiKey: string | null;
  /** Gemini Developer API key shared by Flash-Lite and Gemini Decision 1. */
  geminiApiKey: string | null;
}

/**
 * Parses a comma-separated provider allowlist (or defaults to all four contenders).
 * @param raw Optional comma-separated list from `--providers`, e.g. `"jev"` or `"gemini-flash-lite,jev"`.
 * @returns Validated unique provider IDs in canonical `PROVIDER_IDS` order.
 */
export function parseProviderAllowlist(raw: string | undefined): ProviderId[] {
  if (raw === undefined) return [...PROVIDER_IDS];
  const tokens = raw.split(",").map((part) => part.trim());
  if (tokens.length === 0 || tokens.some((token) => token.length === 0)) {
    throw new Error(
      `Invalid --providers value "${raw}". Expected a comma-separated list from: ${PROVIDER_IDS.join(", ")}.`,
    );
  }
  const allowed = new Set<string>(PROVIDER_IDS);
  for (const token of tokens) {
    if (!allowed.has(token)) {
      throw new Error(
        `Invalid provider ID "${token}". Expected one of: ${PROVIDER_IDS.join(", ")}.`,
      );
    }
  }
  const selected = new Set<ProviderId>(tokens as ProviderId[]);
  return PROVIDER_IDS.filter((id) => selected.has(id));
}

/**
 * Returns the unique environment variable names required for the selected providers.
 * @param providerIds Selected provider IDs for a run.
 * @returns Required environment variable names in deterministic order.
 */
export function requiredEnvVarsForProviders(providerIds: readonly ProviderId[]): string[] {
  const seen = new Set<string>();
  const required: string[] = [];
  for (const id of providerIds) {
    const envVar = PROVIDER_ENV_KEY[id];
    if (!seen.has(envVar)) {
      seen.add(envVar);
      required.push(envVar);
    }
  }
  return required;
}

/**
 * Reads provider API keys without logging them.
 * @param env Environment map supplied by the CLI.
 * @returns The three keys required by the four contenders, or null for missing keys.
 */
export function readProviderConfiguration(env: Readonly<Record<string, string | undefined>>): ProviderConfiguration {
  return {
    jevApiKey: env.JEV_API_KEY ?? null,
    openAiApiKey: env.OPENAI_API_KEY ?? null,
    geminiApiKey: env.GEMINI_API_KEY ?? null,
  };
}

/**
 * Builds the selected contenders (or all four by default) preserving stripe shape.
 * @param options Shared timeout and fetch implementation.
 * @param configuration Credential presence resolved from named environment variables.
 * @param selectedIds Optional subset of provider IDs; defaults to all four contenders.
 * @returns Selected providers in canonical Flash-Lite, Jev, OpenAI Decisions, Gemini Decisions order.
 */
export function createProviders(
  options: Omit<ProviderBaseOptions, "price">,
  configuration: ProviderConfiguration,
  selectedIds: readonly ProviderId[] = PROVIDER_IDS,
  variant: PromptVariant = "trial1",
): Provider[] {
  const base = { timeoutMs: options.timeoutMs, fetch: options.fetch, variant };
  const selected = new Set<ProviderId>(selectedIds);
  if (variant !== "trial1" && selected.has(BASELINE_ID)) {
    throw new Error(
      `Refusing to include ${BASELINE_ID} for variant "${variant}": carry forward Trial 1 Flash-Lite rows instead.`,
    );
  }
  const providers: Provider[] = [];
  if (selected.has(BASELINE_ID)) {
    providers.push(
      new GeminiFlashLiteProvider(
        { ...base, price: placeholderPrice(FLASH_LITE_PRICE_URL) },
        configuration.geminiApiKey,
      ),
    );
  }
  if (selected.has("jev")) {
    providers.push(
      new JevProvider(
        { ...base, price: placeholderPrice(JEV_PRICE_URL) },
        configuration.jevApiKey,
      ),
    );
  }
  if (selected.has("openai-decisions")) {
    providers.push(
      new OpenAIDecisionsProvider(
        { ...base, price: placeholderPrice(OPENAI_PRICE_URL) },
        configuration.openAiApiKey,
      ),
    );
  }
  if (selected.has("gemini-decision")) {
    providers.push(
      new GeminiDecisionProvider(
        { ...base, price: placeholderPrice(GEMINI_DECISION_PRICE_URL) },
        configuration.geminiApiKey,
      ),
    );
  }
  return providers;
}

