export {
  BASELINE_ID,
  PROVIDER_IDS,
  PROMPT_VARIANTS,
  type CompactResultRecord,
  type FailureKind,
  type Fixture,
  type FixtureImage,
  type FixtureLabel,
  type FixtureSplit,
  type MetricsYaml,
  type PriceMetadata,
  type PromptVariant,
  type ProviderId,
  type RunYaml,
} from "./schemas";
import type {
  FailureKind,
  Fixture,
  FixtureLabel,
  FixtureSplit,
  PriceMetadata,
  PromptVariant,
  ProviderId,
} from "./schemas";

/** Billable modality-level provider usage retained in saved rows. */
export interface ProviderUsage {
  /** Billable input tokens, including image tokens when reported by the provider. */
  inputTokens: number | null;
  /** Billable generated output tokens; decision APIs may report zero. */
  outputTokens: number | null;
  /** Tokens consumed by provider-side reasoning, when exposed. */
  reasoningTokens: number | null;
  /** Provider-reported aggregate token count, when exposed. */
  totalTokens: number | null;
  /** Per-modality input counts, preserved for image-cost coverage. */
  inputTokensByModality: Readonly<Record<string, number>>;
}

/** Estimated or unavailable cost for a saved provider attempt. */
export interface DecisionCost {
  /** `estimated` uses public token rates; `unavailable` explicitly preserves unknown cost. */
  kind: "estimated" | "unavailable";
  /** Estimated USD amount, or null when provider usage did not permit estimation. */
  usd: number | null;
  /** Rate source and date used for the estimate. */
  price: PriceMetadata | null;
  /** Why cost is unavailable when `usd` is null. */
  reason: string | null;
}

/** Typed successful provider answer before benchmark metadata is attached. */
export interface ProviderDecision {
  /** Native provider score on its original scale. */
  score: number;
  /** Structured or typed answer categories supplied by the provider, when available. */
  categories: string[];
  /** Provider-returned version, including resolved aliases when exposed. */
  model: string;
  /** Provider-reported token usage for this attempt. */
  usage: ProviderUsage;
  /** Request-specific native metadata safe to retain for diagnosis without email content. */
  metadata: Readonly<Record<string, unknown>>;
}

/** One reusable saved row for exactly one provider/fixture attempt. */
export interface ResultRow {
  /** Composite lookup key `<fixtureId>/<provider>`. */
  key: string;
  /** Run identifier shared by rows written together (resolved from `run.yaml` when loaded). */
  runId: string;
  /** ISO timestamp at which the provider call attempt started (optional on compact rows). */
  startedAt?: string;
  /** Fixture identifier from the input corpus. */
  fixtureId: string;
  /** Fixture partition joined from the fixture corpus for report-only reuse. */
  split: FixtureSplit;
  /** Human label joined from the fixture corpus; providers never receive it. */
  label: FixtureLabel;
  /** Audit-only difficulty joined from the fixture corpus, never sent to providers. */
  difficulty: Fixture["difficulty"] | null;
  /** Provider identifier. */
  provider: ProviderId;
  /** Requested or resolved model version (resolved from `run.yaml` when loaded). */
  model: string;
  /** `ok` contains a native score; other states cannot be treated as benign. */
  status: "ok" | FailureKind;
  /** Native score on the provider's own scale, null on failure. */
  score: number | null;
  /** Provider categories, empty if unsupported or failed. */
  categories: string[];
  /** End-to-end dispatch-to-decision latency in milliseconds, including failures. */
  elapsedMs: number;
  /** Provider usage or null on failures without billable metadata. */
  usage: ProviderUsage | null;
  /** Public-rate estimate or explicit unknown cost. */
  cost: DecisionCost;
  /** Sanitized failure description, present only when `status` is not `ok`. */
  error: string | null;
  /** Provider-native non-content metadata useful for reproducibility. */
  metadata: Readonly<Record<string, unknown>>;
}

/** Contract consumed by the striped benchmark runner. */
export abstract class Provider {
  /** Stable provider identifier stored in every result row. */
  abstract readonly id: ProviderId;
  /** Pinned model requested by this provider implementation. */
  abstract readonly requestedModel: string;
  /** Native endpoint or transport name frozen into a run. */
  abstract readonly transport: string;

  /**
   * Makes exactly one provider attempt and returns either a native answer or a classified failure.
   * @param fixture Sanitized email evidence; labels and provenance must not appear in this value sent to providers.
   * @param fixtureDirectory Directory used only to resolve local image snapshot paths.
   * @param runId Identifier shared by all rows in the current run.
   * @returns A reusable row containing timing, score, failure, usage, and estimated cost.
   */
  abstract classify(fixture: Fixture, fixtureDirectory: string, runId: string): Promise<ResultRow>;
}

/** Run configuration frozen into `run.yaml` and report generation. */
export interface RunMetadata {
  /** Stable run identifier. */
  runId: string;
  /** ISO time the run began. */
  startedAt: string;
  /** Deterministic shuffle seed recorded for replayable ordering. */
  seed: number;
  /** Canonical source file used to load fixtures (relative to benchmark/ when inside it). */
  fixtureFile: string;
  /** Number of fixtures attempted. */
  fixtureCount: number;
  /** Prompt/request variant used for this run (defaults to trial1 when omitted). */
  variant?: PromptVariant;
  /** Provider/model/transport/pricing snapshot used by the run. */
  providers: ReadonlyArray<{
    /** Stable provider identifier. */
    id: ProviderId;
    /** Pinned requested model ID. */
    model: string;
    /** Official endpoint or transport. */
    transport: string;
    /** Dated public token rate metadata, when available. */
    price?: PriceMetadata;
  }>;
}
