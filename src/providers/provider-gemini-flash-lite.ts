import {
  AbstractProvider,
  assertMime,
  bytesToBase64,
  PRICE_DATE,
  ProviderAttemptError,
  requireNumber,
  requireRecord,
  type PreparedInput,
  type ProviderBaseOptions,
} from "../provider-base";
import { LLM_PROMPT, LLM_RESPONSE_SCHEMA } from "../prompt";
import { BASELINE_ID, type ProviderDecision, type ProviderUsage } from "../types";

/** Official pricing reference for Gemini 3.5 Flash-Lite on the Developer API. */
export const FLASH_LITE_PRICE_URL = "https://aistudio.google.com/docs/models/gemini-3.5-flash-lite#pricing";

/** Gemini 3.5 Flash-Lite returning a 0–100 phishing risk through structured output. */
export class GeminiFlashLiteProvider extends AbstractProvider {
  /** Stable contender key for saved rows. */
  public override readonly id = BASELINE_ID;
  /** Explicit Developer API model ID; do not rely on a retired alias. */
  public override readonly requestedModel = "gemini-3.5-flash-lite";
  /** Structured generation endpoint, distinct from Gemini Decisions. */
  public override readonly transport = `https://generativelanguage.googleapis.com/v1beta/models/${this.requestedModel}:generateContent`;

  /** Gemini Developer API key shared with the Google Decisions contender. */
  private readonly apiKey: string | null;

  /**
   * @param options Shared request lifecycle settings.
   * @param apiKey Value of `GEMINI_API_KEY`, or null if unconfigured.
   */
  public constructor(options: ProviderBaseOptions, apiKey: string | null) {
    super({
      ...options,
      price: {
        inputUsdPerMillion: 0.3,
        outputUsdPerMillion: 2.5,
        asOf: PRICE_DATE,
        source: FLASH_LITE_PRICE_URL,
        note: "Gemini Developer API Standard paid tier, uncached text/image input. Output includes thinking tokens; free-tier and cache discounts are not estimated.",
      },
    });
    if (this.variant !== "trial1") {
      throw new Error(`Refusing to instantiate ${BASELINE_ID} for variant "${this.variant}": carry forward Trial 1 rows instead.`);
    }
    this.apiKey = apiKey;
  }

  /** @inheritdoc */
  protected override async decide(input: PreparedInput, signal: AbortSignal): Promise<ProviderDecision> {
    if (!this.apiKey) throw new ProviderAttemptError("configuration", "GEMINI_API_KEY is required for Flash-Lite.");
    const parts: unknown[] = [{ text: input.text }];
    for (const image of input.images) {
      assertMime(image, ["image/jpeg", "image/png", "image/webp"]);
      parts.push({ inlineData: { mimeType: image.mimeType, data: bytesToBase64(image.bytes) } });
    }
    const response = await this.requestJson(
      this.transport,
      {
        method: "POST",
        headers: { "x-goog-api-key": this.apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: LLM_PROMPT }] },
          contents: [{ role: "user", parts }],
          generationConfig: {
            responseMimeType: "application/json",
            responseSchema: LLM_RESPONSE_SCHEMA,
          },
        }),
      },
      signal,
    );
    const candidates = response.candidates;
    if (!Array.isArray(candidates) || candidates.length === 0) {
      throw new ProviderAttemptError("response", "Flash-Lite response did not contain a candidate.");
    }
    const candidate = requireRecord(candidates[0], "candidates[0]");
    const content = requireRecord(candidate.content, "candidates[0].content");
    const text = Array.isArray(content.parts)
      ? content.parts
          .map((part: unknown) => requireRecord(part, "content.parts[]"))
          .filter((part) => part.thought !== true && typeof part.text === "string")
          .map((part) => part.text)
          .join("")
      : "";
    if (!text) {
      throw new ProviderAttemptError("response", "Flash-Lite candidate did not contain text.");
    }
    const parsed: unknown = JSON.parse(text);
    const result = requireRecord(parsed, "structured answer");
    if (
      !Array.isArray(result.signals) ||
      !result.signals.every((value: unknown) => typeof value === "string") ||
      typeof result.explanation !== "string"
    ) {
      throw new ProviderAttemptError("response", "Flash-Lite answer did not satisfy the response schema.");
    }
    const usageMetadata = requireRecord(response.usageMetadata, "usageMetadata");
    return {
      score: requireNumber(result.phishing_risk, "structured answer.phishing_risk"),
      categories: [],
      model: typeof response.modelVersion === "string" ? response.modelVersion : this.requestedModel,
      usage: usageFromGenerateContent(usageMetadata),
      metadata: { finishReason: candidate.finishReason ?? null },
    };
  }
}

function usageFromGenerateContent(usage: Record<string, unknown>): ProviderUsage {
  const inputTokensByModality: Record<string, number> = {};
  if (Array.isArray(usage.promptTokensDetails)) {
    for (const item of usage.promptTokensDetails) {
      if (
        typeof item === "object" &&
        item !== null &&
        "modality" in item &&
        "tokenCount" in item &&
        typeof item.modality === "string" &&
        typeof item.tokenCount === "number"
      ) {
        inputTokensByModality[item.modality] = item.tokenCount;
      }
    }
  }
  return {
    inputTokens: requireNumber(usage.promptTokenCount, "usageMetadata.promptTokenCount"),
    outputTokens: requireNumber(usage.candidatesTokenCount, "usageMetadata.candidatesTokenCount"),
    reasoningTokens: typeof usage.thoughtsTokenCount === "number" ? usage.thoughtsTokenCount : null,
    totalTokens: requireNumber(usage.totalTokenCount, "usageMetadata.totalTokenCount"),
    inputTokensByModality,
  };
}
