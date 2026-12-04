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
import { decisionQuestions } from "../prompt";
import type { ProviderDecision, ProviderUsage } from "../types";

/** Official pricing reference for the OpenAI Decisions API. */
export const OPENAI_PRICE_URL = "https://developers.openai.com/api/docs/guides/decisions#pricing-and-availability";

/** OpenAI's dedicated Decisions endpoint, not a chat or Responses model call. */
export class OpenAIDecisionsProvider extends AbstractProvider {
  /** Stable contender key for saved rows. */
  public override readonly id = "openai-decisions" as const;
  /** Required model ID for the Decisions endpoint. */
  public override readonly requestedModel = "gpt-6-luna";
  /** Dedicated OpenAI Decisions route. */
  public override readonly transport = "https://api.openai.com/v1/decisions";

  /** OpenAI bearer credential read from `OPENAI_API_KEY`. */
  private readonly apiKey: string | null;

  /**
   * @param options Shared request lifecycle settings.
   * @param apiKey Value read from `OPENAI_API_KEY` by configuration only.
   */
  public constructor(options: ProviderBaseOptions, apiKey: string | null) {
    super({
      ...options,
      price: {
        inputUsdPerMillion: 0.1,
        outputUsdPerMillion: 0,
        asOf: PRICE_DATE,
        source: OPENAI_PRICE_URL,
        note: "Decisions uncached input rate; outputs are not charged. Excludes cache reads/writes, long context, and regional adjustments.",
      },
    });
    this.apiKey = apiKey;
  }

  /** @inheritdoc */
  protected override async decide(input: PreparedInput, signal: AbortSignal): Promise<ProviderDecision> {
    if (!this.apiKey) {
      throw new ProviderAttemptError("configuration", "OPENAI_API_KEY is required for the OpenAI Decisions contender.");
    }
    const content: unknown[] = [{ type: "input_text", text: input.text }];
    for (const image of input.images) {
      assertMime(image, ["image/jpeg", "image/png", "image/webp", "image/gif", "image/bmp"]);
      content.push({
        type: "input_image",
        image_url: `data:${image.mimeType};base64,${bytesToBase64(image.bytes)}`,
      });
    }
    const questions = decisionQuestions(this.variant);
    const response = await this.requestJson(
      this.transport,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: this.requestedModel,
          input: [{ role: "user", content }],
          questions: questions.map((q) => ({ type: "predicate", name: q.name, instructions: q.instructions })),
        }),
      },
      signal,
    );
    const answers = response.answers;
    if (!Array.isArray(answers) || answers.length === 0) {
      throw new ProviderAttemptError("response", "Decisions response did not contain an answer.");
    }
    const usage = response.usage ? requireRecord(response.usage, "usage") : null;
    const parsedUsage = usage ? usageFromOpenAi(usage) : this.emptyUsage();
    const model = typeof response.model === "string" ? response.model : this.requestedModel;
    const byName = new Map<string, Record<string, unknown>>();
    for (let index = 0; index < answers.length; index += 1) {
      const entry = requireRecord(answers[index], `answers[${index}]`);
      if (entry.type === "refusal") {
        throw new ProviderAttemptError("response", "Decisions API refused the predicate.");
      }
      if (entry.type === "predicate" && typeof entry.name === "string") byName.set(entry.name, entry);
    }
    const subScores = Object.fromEntries(
      questions.map((q) => {
        const entry = byName.get(q.name);
        if (!entry) throw new ProviderAttemptError("response", "Decisions API did not answer the requested predicate.");
        return [q.name, requireNumber(entry.probability, `answers.${q.name}.probability`)];
      }),
    );
    return {
      score: Math.max(...Object.values(subScores)),
      categories: [],
      model,
      usage: parsedUsage,
      metadata: { answerType: "predicate", ...(questions.length > 1 ? { subScores } : {}) },
    };
  }
}

function usageFromOpenAi(usage: Record<string, unknown>): ProviderUsage {
  return {
    inputTokens: requireNumber(usage.input_tokens, "usage.input_tokens"),
    outputTokens: requireNumber(usage.output_tokens, "usage.output_tokens"),
    reasoningTokens:
      typeof usage.output_tokens_details === "object" &&
      usage.output_tokens_details !== null &&
      "reasoning_tokens" in usage.output_tokens_details &&
      typeof usage.output_tokens_details.reasoning_tokens === "number"
        ? usage.output_tokens_details.reasoning_tokens
        : null,
    totalTokens:
      typeof usage.total_tokens === "number"
        ? usage.total_tokens
        : requireNumber(usage.input_tokens, "usage.input_tokens") +
          requireNumber(usage.output_tokens, "usage.output_tokens"),
    inputTokensByModality: {},
  };
}
