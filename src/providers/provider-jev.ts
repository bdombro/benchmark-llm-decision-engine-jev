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
import type { ProviderDecision } from "../types";

/** Official pricing reference for TypeSafe Jev 1.14. */
export const JEV_PRICE_URL = "https://docs.typesafe.ai/models";

/** TypeSafe Jev 1.14 over the official System One API and a pinned model ID. */
export class JevProvider extends AbstractProvider {
  /** Stable contender key for saved rows. */
  public override readonly id = "jev" as const;
  /** Pinned version verified in TypeSafe's official model table. */
  public override readonly requestedModel = "jev-1.14.0";
  /** Official TypeSafe endpoint documented for Jev. */
  public override readonly transport = "https://api.typesafe.ai/v1/systemone";

  /** TypeSafe bearer credential name is deliberately kept internal. */
  private readonly apiKey: string | null;

  /**
   * @param options Shared request lifecycle settings.
   * @param apiKey Value read from `JEV_API_KEY` by configuration only.
   */
  public constructor(options: ProviderBaseOptions, apiKey: string | null) {
    super({
      ...options,
      price: {
        inputUsdPerMillion: 0.042,
        outputUsdPerMillion: 0,
        asOf: PRICE_DATE,
        source: JEV_PRICE_URL,
        note: "Standard Jev input-token rate; TypeSafe currently bills no output tokens.",
      },
    });
    this.apiKey = apiKey;
  }

  /** @inheritdoc */
  protected override async decide(input: PreparedInput, signal: AbortSignal): Promise<ProviderDecision> {
    if (!this.apiKey) {
      throw new ProviderAttemptError("configuration", "JEV_API_KEY is required for the Jev contender.");
    }
    const assets: Record<string, { type: "image"; format: "png" | "jpg"; data_base64: string }> = {};
    const imageReferences = input.images.map((image, index) => {
      assertMime(image, ["image/jpeg", "image/png"]);
      const reference = `__benchmark_image_${index}__`;
      assets[reference] = {
        type: "image",
        format: image.mimeType === "image/png" ? "png" : "jpg",
        data_base64: bytesToBase64(image.bytes),
      };
      return reference;
    });
    const questions = decisionQuestions(this.variant);
    const response = await this.requestJson(
      this.transport,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          "Content-Type": "application/json",
          ...(input.images.length > 0 ? { "TypeSafe-Danger-Zone-Images": "true" } : {}),
        },
        body: JSON.stringify({
          model: this.requestedModel,
          state: { email: input.text, images: imageReferences },
          ...(input.images.length > 0 ? { assets } : {}),
          questions: Object.fromEntries(questions.map((q) => [q.name, { type: "noul", instructions: q.instructions }])),
        }),
      },
      signal,
    );
    const answers = requireRecord(response.answers, "answers");
    const usage = requireRecord(response.usage, "usage");
    const parsedUsage = {
      inputTokens: requireNumber(usage.input_tokens, "usage.input_tokens"),
      outputTokens: requireNumber(usage.output_tokens, "usage.output_tokens"),
      reasoningTokens: null,
      totalTokens:
        requireNumber(usage.input_tokens, "usage.input_tokens") +
        requireNumber(usage.output_tokens, "usage.output_tokens"),
      inputTokensByModality: {},
    };
    const model = typeof response.model === "string" ? response.model : this.requestedModel;
    const subScores = Object.fromEntries(
      questions.map((q) => [q.name, requireNumber(requireRecord(answers[q.name], `answers.${q.name}`).noul, `answers.${q.name}.noul`)]),
    );
    return {
      score: Math.max(...Object.values(subScores)),
      categories: [],
      model,
      usage: parsedUsage,
      metadata: { answerType: "noul", ...(questions.length > 1 ? { subScores } : {}) },
    };
  }
}
