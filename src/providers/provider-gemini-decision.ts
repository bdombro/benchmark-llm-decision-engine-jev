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

/** Official pricing reference for Gemini Decision 1 on the Developer API. */
export const GEMINI_DECISION_PRICE_URL = "https://aistudio.google.com/docs/models/gemini-decision-1#pricing";

/** Google Gemini Decision 1 over the Developer API, separate from the Flash-Lite baseline. */
export class GeminiDecisionProvider extends AbstractProvider {
  /** Stable contender key for saved rows. */
  public override readonly id = "gemini-decision" as const;
  /** Official Decision 1 model code. */
  public override readonly requestedModel = "gemini-decision-1";
  /** Dedicated Gemini Developer API Decisions endpoint. */
  public override readonly transport = "https://generativelanguage.googleapis.com/v1beta/decisions";

  /** Gemini Developer API key read from `GEMINI_API_KEY`. */
  private readonly apiKey: string | null;

  /**
   * @param options Shared request lifecycle settings.
   * @param apiKey Value read from `GEMINI_API_KEY` by configuration only.
   */
  public constructor(options: ProviderBaseOptions, apiKey: string | null) {
    super({
      ...options,
      price: {
        inputUsdPerMillion: 0.1,
        outputUsdPerMillion: 0,
        asOf: PRICE_DATE,
        source: GEMINI_DECISION_PRICE_URL,
        note: "Paid-tier Standard input rate; API emits zero output tokens. Free-tier and regional billing may differ.",
      },
    });
    this.apiKey = apiKey;
  }

  /** @inheritdoc */
  protected override async decide(input: PreparedInput, signal: AbortSignal): Promise<ProviderDecision> {
    if (!this.apiKey) {
      throw new ProviderAttemptError(
        "configuration",
        "GEMINI_API_KEY is required for the Gemini Decision contender.",
      );
    }
    const sharedInput: unknown[] = [{ type: "text", text: input.text }];
    for (const image of input.images) {
      assertMime(image, [
        "image/png",
        "image/jpeg",
        "image/webp",
        "image/heic",
        "image/heif",
        "image/gif",
        "image/bmp",
        "image/tiff",
      ]);
      sharedInput.push({ type: "image", data: bytesToBase64(image.bytes), mime_type: image.mimeType });
    }
    const questions = decisionQuestions(this.variant);
    const response = await this.requestJson(
      this.transport,
      {
        method: "POST",
        headers: { "x-goog-api-key": this.apiKey, "Content-Type": "application/json" },
        body: JSON.stringify({
          model: this.requestedModel,
          input: sharedInput,
          questions: Object.fromEntries(questions.map((q) => [q.name, { type: "noul", instructions: q.instructions }])),
        }),
      },
      signal,
    );
    const answers = requireRecord(response.answers, "answers");
    const usage = requireRecord(response.usage, "usage");
    const parsedUsage = usageFromGeminiDecision(usage);
    const answerRecords = questions.map((q) => [q.name, requireRecord(answers[q.name], `answers.${q.name}`)] as const);
    const subScores = Object.fromEntries(
      answerRecords.map(([name, answer]) => [name, requireNumber(answer.noul, `answers.${name}.noul`)]),
    );
    const confidences = Object.fromEntries(answerRecords.map(([name, answer]) => [name, answer.confidence ?? null]));
    return {
      score: Math.max(...Object.values(subScores)),
      categories: [],
      model: this.requestedModel,
      usage: parsedUsage,
      metadata: questions.length > 1 ? { subScores, confidences } : { confidence: confidences.phishing ?? null },
    };
  }
}

function usageFromGeminiDecision(usage: Record<string, unknown>): ProviderUsage {
  const inputTokensByModality: Record<string, number> = {};
  if (Array.isArray(usage.input_tokens_by_modality)) {
    for (const item of usage.input_tokens_by_modality) {
      if (
        typeof item === "object" &&
        item !== null &&
        "modality" in item &&
        "tokens" in item &&
        typeof item.modality === "string" &&
        typeof item.tokens === "number"
      ) {
        inputTokensByModality[item.modality] = item.tokens;
      }
    }
  }
  return {
    inputTokens: requireNumber(usage.total_input_tokens, "usage.total_input_tokens"),
    outputTokens: requireNumber(usage.total_output_tokens, "usage.total_output_tokens"),
    reasoningTokens: null,
    totalTokens: requireNumber(usage.total_tokens, "usage.total_tokens"),
    inputTokensByModality,
  };
}
