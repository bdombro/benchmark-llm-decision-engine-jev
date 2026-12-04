import { z } from "zod";

export const BASELINE_ID = "gemini-flash-lite" as const;
export const PROVIDER_IDS = [BASELINE_ID, "jev", "openai-decisions", "gemini-decision"] as const;
export const PROMPT_VARIANTS = ["trial1", "trial2", "trial3"] as const;
export const FIXTURE_LABELS = ["phishing", "legitimate", "known_scam", "synthetic_probe", "unresolved"] as const;
export const FIXTURE_SPLITS = ["calibration", "holdout"] as const;
export const FAILURE_KINDS = ["timeout", "configuration", "unsupported_image", "http", "response"] as const;
export const DIFFICULTIES = ["hard_negative", "ordinary", "other"] as const;

export const ProviderIdSchema = z.enum(PROVIDER_IDS);
export const PromptVariantSchema = z.enum(PROMPT_VARIANTS);
export const FixtureLabelSchema = z.enum(FIXTURE_LABELS);
export const FixtureSplitSchema = z.enum(FIXTURE_SPLITS);
export const FailureKindSchema = z.enum(FAILURE_KINDS);
export const DifficultySchema = z.enum(DIFFICULTIES);

export const PriceMetadataSchema = z.object({
  /** Public USD rate per 1M input tokens. */
  inputUsdPerMillion: z.number().min(0),
  /** Public USD rate per 1M output (and thinking, where billed) tokens. */
  outputUsdPerMillion: z.number().min(0),
  /** ISO date (YYYY-MM-DD) when the pricing was verified. */
  asOf: z.string().min(1),
  /** Official provider pricing documentation URL. */
  source: z.string().min(1),
  /** Billing caveats such as unestimated cache, batch, or free-tier discounts. */
  note: z.string(),
});

export const FixtureImageSchema = z.object({
  /** Fixture-relative local image path without URL schemes or `..` traversal. */
  path: z
    .string()
    .min(1)
    .refine(
      (path) =>
        !path.includes("://") &&
        !path.startsWith("/") &&
        !path.startsWith("~") &&
        !path.split(/[\\/]/).includes(".."),
      "must be a local relative path without traversal",
    ),
  /** Image MIME type (must start with `image/`). */
  mimeType: z
    .string()
    .min(1)
    .refine((mime) => mime.startsWith("image/"), "must be an image MIME type"),
});

export const FixtureSchema = z.object({
  /** Unique fixture identifier across the corpus. */
  id: z.string().trim().min(1),
  /** Evaluation partition; whole families must stay in one split. */
  split: FixtureSplitSchema,
  /** Ground-truth or secondary audit label, never sent to providers. */
  label: FixtureLabelSchema,
  /** Provenance/review basis for `label`, never sent to providers. */
  labelBasis: z.string().trim().min(1),
  /** Sanitized source identifier, never sent to providers. */
  source: z.string().trim().min(1),
  /** Campaign/template family key; must not span both splits. */
  family: z.string().trim().min(1),
  /** Optional audit-only difficulty tag (e.g. `hard_negative`), never sent to providers. */
  difficulty: DifficultySchema.optional(),
  sender: z.string().trim().min(1),
  subject: z.string().trim().min(1),
  body: z.string().trim().min(1),
  /** Integer recipient count or `"unknown"` when headers omitted it. */
  recipientCount: z.union([z.int().min(0), z.literal("unknown")]),
  /** Local image snapshots attached to the email (capped at 10). */
  images: z.array(FixtureImageSchema).max(10).default([]),
});

export const RunYamlSchema = z
  .object({
    /** Stable identifier shared by all artifacts in this run. */
    runId: z.string().min(1),
    /** ISO-8601 timestamp when the run started. */
    startedAt: z.iso.datetime(),
    /** Deterministic 32-bit shuffle seed used to order fixtures. */
    seed: z.int().min(0),
    /** Fixture manifest path (relative to `benchmark/` when inside it). */
    fixtureFile: z.string().min(1),
    /** Number of fixtures in the run. */
    fixtureCount: z.int().min(1),
    /** Prompt/request variant (`trial1` when omitted). */
    variant: PromptVariantSchema.optional(),
    /** Provider/model/transport/pricing snapshot frozen at run start. */
    providers: z.partialRecord(
      ProviderIdSchema,
      z.object({
        /** Pinned model ID requested from the provider. */
        model: z.string().min(1),
        /** Official endpoint URL or transport identifier. */
        transport: z.string().min(1),
        /** Dated public token rate metadata, when available. */
        price: PriceMetadataSchema.optional(),
      }),
    ),
  })
  .meta({
    id: "run.schema.json",
    title: "Benchmark Run Metadata",
    description: "Frozen provenance and provider/pricing snapshot written once per benchmark run to run.yaml.",
  });

export const CompactResultSchema = z
  .object({
    /** Composite lookup key `<fixtureId>/<provider>`. */
    key: z
      .string()
      .regex(/^[^/]+\/(gemini-flash-lite|jev|openai-decisions|gemini-decision)$/),
    fixtureId: z.string().min(1),
    provider: ProviderIdSchema,
    /** Attempt outcome; non-`ok` values are never treated as benign. */
    status: z.union([z.literal("ok"), FailureKindSchema]),
    /** Native provider score (0–100 integer for Flash-Lite, 0–1 for challengers), or null on failure. */
    score: z.number().nullable(),
    /** End-to-end attempt latency in milliseconds, including failures. */
    elapsedMs: z.number().min(0),
    /** Billable input tokens (null if omitted by provider). */
    inputTokens: z.int().min(0).nullable().optional(),
    /** Billable output tokens (null if omitted by provider). */
    outputTokens: z.int().min(0).nullable().optional(),
    /** Provider-side reasoning/thinking tokens, when exposed. */
    reasoningTokens: z.int().min(0).nullable().optional(),
    /** Provider-reported total token count, when exposed. */
    totalTokens: z.int().min(0).nullable().optional(),
    /** Estimated USD cost for this attempt, or null when unavailable. */
    costUsd: z.number().min(0).nullable().optional(),
    /** Reason cost is unavailable when `costUsd` is omitted or null. */
    costReason: z.string().optional(),
    /** Per-question 0–1 sub-scores for multi-question variants (e.g. Trial 3). */
    subScores: z.record(z.string(), z.number().min(0).max(1)).optional(),
    /** Structured abuse categories returned by the provider, when supported. */
    categories: z.array(z.string()).optional(),
    /** Sanitized failure message (present only when `status` is not `ok`). */
    error: z.string().optional(),
  })
  .meta({
    id: "result.schema.json",
    title: "Benchmark Compact Result Record",
    description: "One flat, keyed provider/fixture attempt line in results.jsonl.",
  });

const MetricsProviderSchema = z.object({
  model: z.string().min(1),
  /** Calibrated native score cutoff (>= 70 for Flash-Lite), or null if unavailable. */
  threshold: z.number().nullable(),
  /** Completed decisions over total attempted rows as `"<completed>/<total>"`. */
  coverage: z.string().regex(/^[0-9]+\/[0-9]+$/),
  /** Full-run phishing counts at `threshold`, or null if `threshold` is unavailable. */
  phishing: z
    .object({
      caught: z.int().min(0),
      missed: z.int().min(0),
      total: z.int().min(0),
    })
    .nullable(),
  /** Full-run legitimate counts at `threshold`, or null if `threshold` is unavailable. */
  legitimate: z
    .object({
      flagged: z.int().min(0),
      cleared: z.int().min(0),
      total: z.int().min(0),
      hardNegativeFlagged: z.int().min(0),
      hardNegativeTotal: z.int().min(0),
    })
    .nullable(),
  /** Full-run 50th-percentile latency in ms over successful decisions, or null. */
  p50Ms: z.number().min(0).nullable(),
  /** Full-run 95th-percentile latency in ms over successful decisions, or null. */
  p95Ms: z.number().min(0).nullable(),
  /** Median challenger-minus-Flash-Lite latency in ms on paired successes, or null. */
  pairedMedianDeltaMs: z.number().nullable(),
  /** Total estimated USD spend across all rows, or null if any row has unknown cost. */
  estimatedCostUsd: z.number().min(0).nullable(),
  /** Extrapolated USD per 1,000 completed decisions, or null if cost is unavailable. */
  costPerThousandUsd: z.number().min(0).nullable(),
  /** Count of timeout failures. */
  timeouts: z.int().min(0),
  /** Count of non-timeout failures. */
  errors: z.int().min(0),
});

export const MetricsYamlSchema = z
  .object({
    runId: z.string().min(1),
    variant: PromptVariantSchema.optional(),
    seed: z.int().min(0),
    fixtureCount: z.int().min(1),
    /** Flash-Lite calibration false-positive fraction `"<flagged>/<total>"`, or null if baseline is absent. */
    baselineCalibrationFpr: z
      .string()
      .regex(/^[0-9]+\/[0-9]+$/)
      .nullable(),
    providers: z.partialRecord(ProviderIdSchema, MetricsProviderSchema),
    /** Holdout `<fixtureId>/<provider>` pairs where a challenger disagrees with Flash-Lite. */
    holdoutDisagreements: z.array(
      z.string().regex(/^[^/]+\/(jev|openai-decisions|gemini-decision)$/),
    ),
  })
  .meta({
    id: "metrics.schema.json",
    title: "Benchmark Metrics Summary",
    description: "Precomputed calibration, full-run accuracy, latency, cost, and holdout disagreement metrics in metrics.yaml.",
  });

export type ProviderId = z.infer<typeof ProviderIdSchema>;
export type PromptVariant = z.infer<typeof PromptVariantSchema>;
export type FixtureLabel = z.infer<typeof FixtureLabelSchema>;
export type FixtureSplit = z.infer<typeof FixtureSplitSchema>;
export type FailureKind = z.infer<typeof FailureKindSchema>;
export type PriceMetadata = z.infer<typeof PriceMetadataSchema>;
export type FixtureImage = z.infer<typeof FixtureImageSchema>;
export type Fixture = z.infer<typeof FixtureSchema>;
export type RunYaml = z.infer<typeof RunYamlSchema>;
export type CompactResultRecord = z.infer<typeof CompactResultSchema>;
export type MetricsYaml = z.infer<typeof MetricsYamlSchema>;

/** Generates Draft 2020-12 JSON Schemas from the canonical Zod definitions. */
export function buildJsonSchemas() {
  return {
    "run.schema.json": z.toJSONSchema(RunYamlSchema),
    "result.schema.json": z.toJSONSchema(CompactResultSchema),
    "metrics.schema.json": z.toJSONSchema(MetricsYamlSchema),
  };
}
