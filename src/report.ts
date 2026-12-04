import { readFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { loadFixtures } from "./fixtures";
import { decisionQuestions, emailText, LLM_PROMPT } from "./prompt";
import { readRunYaml } from "./runner";
import { CompactResultSchema } from "./schemas";
import {
  BASELINE_ID,
  PROVIDER_IDS,
  type CompactResultRecord,
  type Fixture,
  type FixtureLabel,
  type FixtureSplit,
  type ProviderId,
  type ResultRow,
  type RunMetadata,
} from "./types";

const BENCHMARK_DIR = resolve(import.meta.dir, "..");

/** Opening marker for the generated report section embedded inside a run's `README.md`. */
export const REPORT_BEGIN_MARKER = "<!-- BEGIN GENERATED REPORT -->";

/** Closing marker for the generated report section embedded inside a run's `README.md`. */
export const REPORT_END_MARKER = "<!-- END GENERATED REPORT -->";

/** Wilson interval used for count-based rate uncertainty. */
export interface RateEstimate {
  /** Number of qualifying positives in the denominator. */
  numerator: number;
  /** Number of completed, in-label decisions. */
  denominator: number;
  /** Observed rate. */
  value: number | null;
  /** Lower 95% Wilson bound. */
  low: number | null;
  /** Upper 95% Wilson bound. */
  high: number | null;
}

/** Full-run summary for one provider at its threshold. */
export interface ProviderMetrics {
  /** Provider identifier. */
  provider: ProviderId;
  /** Model text represented in the saved rows. */
  model: string;
  /** Native decision threshold, fixed >= 70 for Flash-Lite or calibration-selected otherwise. */
  threshold: number | null;
  /** Completed decisions divided by expected rows. */
  coverage: RateEstimate;
  /** Full-run phishing true-positive count and rate. */
  phishingRecall: RateEstimate;
  /** Full-run legitimate false-positive count and rate. */
  falsePositiveRate: RateEstimate;
  /** Full-run false-positive count and denominator for confirmed legitimate hard negatives. */
  hardNegativeFalsePositiveRate: RateEstimate;
  /** Full-run p50 end-to-end latency over successful decisions. */
  p50Ms: number | null;
  /** Full-run p95 end-to-end latency over successful decisions. */
  p95Ms: number | null;
  /** Median challenger-minus-Flash-Lite latency on paired successes. */
  pairedMedianDeltaMs: number | null;
  /** Full-run estimated USD, null when any attempt has unknown cost. */
  estimatedCostUsd: number | null;
  /** Full-run estimated USD per 1,000 completed decisions. */
  costPerThousandUsd: number | null;
  /** Number of full-run rows whose cost is unknown. */
  unknownCostRows: number;
  /** Number of full-run provider timeouts. */
  timeouts: number;
  /** Number of full-run non-timeout failures. */
  errors: number;
}

/** A report derived entirely from reusable saved rows. */
export interface BenchmarkReport {
  /** Frozen run metadata from the input file. */
  metadata: RunMetadata;
  /** Flash-Lite's false-positive rate measured on calibration rows at score >= 70. */
  baselineCalibrationFpr: RateEstimate;
  /** Full-run metrics for all providers. */
  providers: ProviderMetrics[];
  /** Counts for known scams and non-headline fixture labels. */
  secondary: ReadonlyArray<{ label: FixtureLabel; split: FixtureSplit; completed: number; flagged: number | null; total: number }>;
  /** Holdout fixture IDs where a completed challenger decision disagrees with Flash-Lite. */
  disagreements: ReadonlyArray<{ fixtureId: string; provider: ProviderId }>;
  /** Specification-mandated interpretation and research limitations. */
  limitations: string[];
}

/**
 * Loads `run.yaml` + keyed `results.jsonl` and joins fixture labels/splits without making provider calls.
 * @param path Path to `results.jsonl` (expects sibling `run.yaml`).
 * @returns Run metadata and all saved result rows.
 */
export async function loadRun(path: string): Promise<{ metadata: RunMetadata; rows: ResultRow[] }> {
  const resultsPath = resolve(path);
  const runDir = dirname(resultsPath);
  const metadata = await readRunYaml(resolve(runDir, "run.yaml"));
  const fixtures = await loadFixtureLookup(metadata.fixtureFile, runDir);
  const modelByProvider = new Map(metadata.providers.map((p) => [p.id, p.model]));
  const priceByProvider = new Map(metadata.providers.map((p) => [p.id, p.price ?? null]));

  const raw = await readFile(resultsPath, "utf8");
  const rows = raw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line, index) => {
      const record = parseCompactRecord(line, index + 1);
      const fixture = fixtures.get(record.fixtureId);
      if (!fixture) {
        throw new Error(`Result at line ${index + 1} references unknown fixture "${record.fixtureId}".`);
      }
      const price = priceByProvider.get(record.provider) ?? null;
      return {
        key: record.key,
        runId: metadata.runId,
        fixtureId: record.fixtureId,
        split: fixture.split,
        label: fixture.label,
        difficulty: fixture.difficulty ?? null,
        provider: record.provider,
        model: modelByProvider.get(record.provider) ?? record.provider,
        status: record.status,
        score: record.score,
        categories: record.categories ?? [],
        elapsedMs: record.elapsedMs,
        usage:
          record.inputTokens !== undefined || record.outputTokens !== undefined
            ? {
                inputTokens: record.inputTokens ?? null,
                outputTokens: record.outputTokens ?? null,
                reasoningTokens: record.reasoningTokens ?? null,
                totalTokens: record.totalTokens ?? null,
                inputTokensByModality: {},
              }
            : null,
        cost:
          record.costUsd !== undefined && record.costUsd !== null
            ? { kind: "estimated" as const, usd: record.costUsd, price, reason: null }
            : {
                kind: "unavailable" as const,
                usd: null,
                price,
                reason: record.costReason ?? record.error ?? "unavailable",
              },
        error: record.error ?? null,
        metadata: record.subScores ? { subScores: record.subScores } : {},
      } satisfies ResultRow;
    });
  validateSavedRows(metadata, rows);
  return { metadata, rows };
}

async function loadFixtureLookup(fixtureFile: string, runDir: string): Promise<Map<string, Fixture>> {
  const candidates = [resolve(runDir, fixtureFile), resolve(BENCHMARK_DIR, fixtureFile)];
  let lastError: unknown;
  for (const candidate of candidates) {
    try {
      const { fixtures } = await loadFixtures(candidate);
      return new Map(fixtures.map((f) => [f.id, f]));
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`Unable to load fixtures from ${fixtureFile}`);
}

/**
 * Carries forward `gemini-flash-lite` rows from a baseline run and combines them with a challenger run.
 * Validates exact fixture parity and complete combined row count without re-calling Flash-Lite.
 * @param baseline Baseline run containing `gemini-flash-lite` rows (e.g. Trial 1).
 * @param challenger Challenger-only run (e.g. Trial 2 or Trial 3).
 * @returns Combined metadata and rows ready for `buildReport`.
 */
export function combineBaselineRun(
  baseline: { metadata: RunMetadata; rows: ResultRow[] },
  challenger: { metadata: RunMetadata; rows: ResultRow[] },
): { metadata: RunMetadata; rows: ResultRow[] } {
  assertSupportedBaseline(baseline.metadata, baseline.rows);
  assertSupportedBaseline(challenger.metadata, challenger.rows);
  const baselineProvider = baseline.metadata.providers.find((provider) => provider.id === BASELINE_ID);
  if (!baselineProvider) {
    throw new Error(`Baseline run ${baseline.metadata.runId} does not include ${BASELINE_ID}.`);
  }
  if (challenger.metadata.providers.some((provider) => provider.id === BASELINE_ID)) {
    throw new Error(`Challenger run ${challenger.metadata.runId} already includes ${BASELINE_ID}.`);
  }
  const baselineRows = baseline.rows.filter((row) => row.provider === BASELINE_ID);
  if (baselineRows.length !== baseline.metadata.fixtureCount) {
    throw new Error(
      `Baseline run ${baseline.metadata.runId} has ${baselineRows.length} ${BASELINE_ID} rows, expected ${baseline.metadata.fixtureCount}.`,
    );
  }
  if (challenger.metadata.fixtureCount !== baseline.metadata.fixtureCount) {
    throw new Error(
      `Fixture count mismatch: baseline has ${baseline.metadata.fixtureCount}, challenger has ${challenger.metadata.fixtureCount}.`,
    );
  }
  const baselineByFixture = new Map(baselineRows.map((row) => [row.fixtureId, row]));
  for (const row of challenger.rows) {
    const baseRow = baselineByFixture.get(row.fixtureId);
    if (!baseRow) {
      throw new Error(`Challenger fixture ${row.fixtureId} is missing from baseline ${BASELINE_ID} rows.`);
    }
    if (baseRow.split !== row.split || baseRow.label !== row.label) {
      throw new Error(`Fixture ${row.fixtureId} split/label disagrees with baseline ${BASELINE_ID}.`);
    }
  }
  const combinedMetadata: RunMetadata = {
    ...challenger.metadata,
    providers: [baselineProvider, ...challenger.metadata.providers],
  };
  const combinedRows = [...baselineRows, ...challenger.rows];
  const expectedTotal = combinedMetadata.fixtureCount * combinedMetadata.providers.length;
  if (combinedRows.length !== expectedTotal) {
    throw new Error(`Combined row count ${combinedRows.length} does not equal expected ${expectedTotal}.`);
  }
  return { metadata: combinedMetadata, rows: combinedRows };
}

/**
 * Calibrates challenger thresholds and computes full-run metrics from saved rows.
 * @param metadata Frozen run metadata.
 * @param rows Saved attempts from one run.
 * @returns Structured report values for Markdown rendering.
 */
export function buildReport(metadata: RunMetadata, rows: ResultRow[]): BenchmarkReport {
  assertSupportedBaseline(metadata, rows);
  const calibrationBaseline = metricsAt(rows, BASELINE_ID, "calibration", 70);
  const baselineCalibrationFpr = calibrationBaseline.fpr;
  const providers = metadata.providers.map((provider) => {
    const threshold =
      provider.id === BASELINE_ID
        ? 70
        : calibrateThreshold(rows, provider.id, baselineCalibrationFpr);
    return summarizeProvider(metadata, rows, provider.id, threshold);
  });
  const disagreements = buildDisagreements(rows, providers);
  const secondary = (["known_scam", "synthetic_probe", "unresolved"] as FixtureLabel[]).flatMap((label) =>
    (["calibration", "holdout"] as FixtureSplit[]).map((split) => {
      const matching = rows.filter((row) => row.label === label && row.split === split);
      const completed = matching.filter((row) => row.status === "ok");
      return {
        label,
        split,
        completed: completed.length,
        flagged: flaggedCount(completed, providers),
        total: matching.length,
      };
    }),
  );
  const hasBaseline = metadata.providers.some((provider) => provider.id === BASELINE_ID);
  const limitations = [
    ...(hasBaseline
      ? []
      : [
          "Flash-Lite baseline was not included in this run; metrics cannot be calibrated against missing Flash-Lite and no Flash-Lite baseline comparison is available.",
        ]),
    "This sample cannot establish production phishing rates, false-positive rates, or review volume.",
    "Full benchmark rates are descriptive. They include the calibration emails used to select challenger thresholds.",
    "Errors, timeouts, and unsupported images are excluded from rate denominators and shown through explicit coverage; they are not benign decisions.",
    "Native challenger probabilities are calibrated independently; Flash-Lite's 70 and a challenger's selected threshold are not equivalent scores.",
    "Costs are public-rate estimates from saved usage, not invoices; cache, priority/long-context, regional, discount, and billed-failure adjustments may be incomplete.",
    "Public quotas are not measured throughput. This runner deliberately makes no consistency repeats, retries, or load tests.",
    "Findings describe permissioned synthetic or public fixtures in this corpus, not production email traffic.",
  ];
  return {
    metadata,
    baselineCalibrationFpr,
    providers,
    disagreements,
    secondary,
    limitations,
  };
}

/**
 * Chooses the threshold with highest calibration phishing recall at no greater Flash-Lite FPR.
 * @param rows Saved rows.
 * @param provider Challenger provider to calibrate.
 * @param fprLimit Flash-Lite's observed fixed-threshold calibration FPR.
 * @returns Frozen native threshold to apply when reporting results.
 */
export function calibrateThreshold(
  rows: ResultRow[],
  provider: ProviderId,
  fprLimit: RateEstimate | number,
): number | null {
  const limit = typeof fprLimit === "number" ? fprLimit : fprLimit.value;
  if (limit === null || !Number.isFinite(limit)) return null;
  const successful = rows.filter(
    (row) =>
      row.provider === provider &&
      row.split === "calibration" &&
      row.status === "ok" &&
      row.score !== null &&
      (row.label === "phishing" || row.label === "legitimate"),
  );
  const phishingCount = successful.filter((row) => row.label === "phishing").length;
  const legitimateCount = successful.filter((row) => row.label === "legitimate").length;
  if (phishingCount === 0 || legitimateCount === 0) return null;
  const scores = successful.map((row) => row.score!);
  const aboveAll = Math.max(...scores) + 1;
  const candidates = [...new Set([...scores, aboveAll])].sort((a, b) => b - a);
  const eligible = candidates.map((threshold) => {
    const { recall, fpr } = metricsAt(rows, provider, "calibration", threshold);
    return { threshold, recall: recall.value, fpr: fpr.value };
  });
  const passing = eligible.filter(
    (candidate): candidate is typeof candidate & { recall: number; fpr: number } =>
      candidate.recall !== null &&
      candidate.fpr !== null &&
      candidate.fpr <= limit,
  );
  passing.sort((a, b) => b.recall - a.recall || b.threshold - a.threshold);
  return passing[0]?.threshold ?? null;
}

/**
 * Renders a concise, non-redundant Markdown report section suitable for embedding in `README.md`.
 * @param report Structured benchmark report.
 * @param options Optional baseline report or loaded run for computing challenger deltas.
 * @returns Markdown section.
 */
export function renderReport(
  report: BenchmarkReport,
  options?: { baseline?: BenchmarkReport | { metadata: RunMetadata; rows: ResultRow[] } },
): string {
  const hasBaseline = report.metadata.providers.some((provider) => provider.id === BASELINE_ID);
  const totalTimeouts = report.providers.reduce((sum, p) => sum + p.timeouts, 0);
  const totalErrors = report.providers.reduce((sum, p) => sum + p.errors, 0);
  const lines = [
    "## Benchmark results",
    "",
    `Run \`${report.metadata.runId}\`${report.metadata.variant ? ` · variant \`${report.metadata.variant}\`` : ""} · seed \`${report.metadata.seed}\` · ${report.metadata.fixtureCount} fixtures`,
    "",
    hasBaseline
      ? `Flash-Lite calibration FPR at >=70: ${formatRate(report.baselineCalibrationFpr)}`
      : "Flash-Lite calibration FPR at >=70: unavailable (Flash-Lite baseline not included in this run; metrics cannot be calibrated against missing Flash-Lite).",
    "",
    "### Headline results",
    "",
    "Accuracy includes both splits. Only calibration emails were used to select decision-engine cutoffs.",
    "",
    "| Provider | Model | Threshold | Coverage | Phishing caught/missed | Legitimate flagged/cleared | Hard-negative FP | p50 ms | p95 ms | Paired Δ ms | Cost / 1,000 | Est. spend |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ...report.providers.map((provider) => {
      const caught = provider.phishingRecall.numerator;
      const missed = provider.phishingRecall.denominator - caught;
      const flagged = provider.falsePositiveRate.numerator;
      const cleared = provider.falsePositiveRate.denominator - flagged;
      const phishingCounts =
        provider.phishingRecall.value === null
          ? "n/a"
          : `${caught}/${missed} (${(provider.phishingRecall.value * 100).toFixed(1)}%)`;
      const legitimateCounts =
        provider.falsePositiveRate.value === null
          ? "n/a"
          : `${flagged}/${cleared} (${(provider.falsePositiveRate.value * 100).toFixed(1)}%)`;
      const hardNeg =
        provider.hardNegativeFalsePositiveRate.value === null
          ? "n/a"
          : `${provider.hardNegativeFalsePositiveRate.numerator}/${provider.hardNegativeFalsePositiveRate.denominator}`;
      const threshold = provider.threshold === null ? "unavailable" : `>= ${formatThreshold(provider.threshold)}`;
      const coverage = `${provider.coverage.numerator}/${provider.coverage.denominator} (${provider.coverage.value === null ? "n/a" : `${(provider.coverage.value * 100).toFixed(1)}%`})`;
      const pairedDelta = formatSignedNumber(provider.pairedMedianDeltaMs);
      const costPer1k =
        provider.costPerThousandUsd === null
          ? `n/a${provider.unknownCostRows > 0 ? ` (${provider.unknownCostRows} unknown)` : ""}`
          : `$${formatNumber(provider.costPerThousandUsd, 4)}${provider.unknownCostRows > 0 ? ` (${provider.unknownCostRows} unknown)` : ""}`;
      const estSpend = provider.estimatedCostUsd === null ? "n/a" : `$${formatNumber(provider.estimatedCostUsd, 6)}`;
      return `| ${provider.provider} | ${provider.model} | ${threshold} | ${coverage} | ${phishingCounts} | ${legitimateCounts} | ${hardNeg} | ${formatNumber(provider.p50Ms)} | ${formatNumber(provider.p95Ms)} | ${pairedDelta} | ${costPer1k} | ${estSpend} |`;
    }),
    "",
    `Timeouts: ${totalTimeouts} · Other errors: ${totalErrors}`,
  ];

  if (options?.baseline) {
    const baselineReport = isBenchmarkReport(options.baseline)
      ? options.baseline
      : buildReport(options.baseline.metadata, options.baseline.rows);
    const deltaRows = renderBaselineDeltas(report, baselineReport);
    if (deltaRows.length > 0) {
      lines.push(
        "",
        `### Deltas vs. baseline (\`${baselineReport.metadata.runId}\`)`,
        "",
        "| Provider | Misses Δ | FP Δ | p50 Δ ms | p95 Δ ms | Cost / 1,000 Δ |",
        "|---|---:|---:|---:|---:|---:|",
        ...deltaRows,
      );
    }
  }

  lines.push(
    "",
    "### Same-email disagreements (holdout only)",
    "",
    !hasBaseline
      ? "Unavailable: Flash-Lite baseline was not included in this run, so paired disagreements cannot be computed."
      : report.disagreements.length > 0
        ? report.disagreements.map((item) => `- \`${item.fixtureId}\`: ${item.provider} disagrees with Flash-Lite`).join("\n")
        : "No holdout disagreements among paired completed decisions.",
  );

  const nonEmptySecondary = report.secondary.filter((item) => item.total > 0);
  if (nonEmptySecondary.length > 0) {
    lines.push(
      "",
      "### Secondary labels",
      "",
      "| Split | Label | Completed | Flagged |",
      "|---|---|---:|---:|",
      ...nonEmptySecondary.map(
        (item) => `| ${item.split} | ${item.label} | ${item.completed}/${item.total} | ${item.flagged ?? "unavailable"} |`,
      ),
    );
  }

  lines.push(
    "",
    ...renderPromptDetails(report.metadata),
    "",
    "### Limitations",
    "",
    ...report.limitations.map((limitation) => `- ${limitation}`),
    "- For provider scale and quota notes, see [benchmark README](../../README.md).",
    "",
  );
  return lines.join("\n");
}

/**
 * Syncs a generated Markdown report into a `README.md` file using `BEGIN`/`END` HTML comment markers.
 * @param readmePath Destination `README.md` path.
 * @param generatedMarkdown Rendered report section.
 * @param options When `updateExisting` is true, replaces content between markers; otherwise skips existing files.
 * @returns Whether the file was newly created (`"wrote"`), updated (`"updated"`), or left untouched (`"skipped"`).
 */
export async function syncReportIntoReadme(
  readmePath: string,
  generatedMarkdown: string,
  options?: { updateExisting?: boolean },
): Promise<"wrote" | "updated" | "skipped"> {
  const updateExisting = options?.updateExisting ?? false;
  let existing: string;
  try {
    existing = await readFile(readmePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    await mkdir(dirname(readmePath), { recursive: true });
    const content = `${REPORT_BEGIN_MARKER}\n${generatedMarkdown.trimEnd()}\n${REPORT_END_MARKER}\n`;
    await writeFile(readmePath, content, { encoding: "utf8", flag: "wx" });
    return "wrote";
  }

  const beginIdx = existing.indexOf(REPORT_BEGIN_MARKER);
  const endIdx = existing.indexOf(REPORT_END_MARKER);
  if (beginIdx === -1 || endIdx === -1 || endIdx < beginIdx) {
    if (!updateExisting) return "skipped";
    throw new Error(
      `Cannot update ${readmePath}: missing or out-of-order ${REPORT_BEGIN_MARKER} / ${REPORT_END_MARKER} markers.`,
    );
  }

  if (!updateExisting) return "skipped";
  const before = existing.slice(0, beginIdx + REPORT_BEGIN_MARKER.length);
  const after = existing.slice(endIdx);
  const updated = `${before}\n${generatedMarkdown.trimEnd()}\n${after}`;
  await writeFile(readmePath, updated, "utf8");
  return "updated";
}

/**
 * Writes a report without overwriting an existing artifact.
 * @param path Destination Markdown path.
 * @param markdown Rendered report.
 */
export async function writeReport(path: string, markdown: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, markdown, { encoding: "utf8", flag: "wx" });
}

/**
 * Renders structured comparison metrics as clean YAML for `metrics.yaml`.
 */
export function renderMetricsYaml(report: BenchmarkReport): string {
  const providersMap = Object.fromEntries(
    report.providers.map((p) => {
      const caught = p.phishingRecall.numerator;
      const missed = p.phishingRecall.denominator - caught;
      const flagged = p.falsePositiveRate.numerator;
      const cleared = p.falsePositiveRate.denominator - flagged;
      return [
        p.provider,
        {
          model: p.model,
          threshold: p.threshold,
          coverage: `${p.coverage.numerator}/${p.coverage.denominator}`,
          phishing: p.phishingRecall.value === null ? null : { caught, missed, total: p.phishingRecall.denominator },
          legitimate:
            p.falsePositiveRate.value === null
              ? null
              : {
                  flagged,
                  cleared,
                  total: p.falsePositiveRate.denominator,
                  hardNegativeFlagged: p.hardNegativeFalsePositiveRate.numerator,
                  hardNegativeTotal: p.hardNegativeFalsePositiveRate.denominator,
                },
          p50Ms: p.p50Ms === null ? null : Number(p.p50Ms.toFixed(2)),
          p95Ms: p.p95Ms === null ? null : Number(p.p95Ms.toFixed(2)),
          pairedMedianDeltaMs: p.pairedMedianDeltaMs === null ? null : Number(p.pairedMedianDeltaMs.toFixed(2)),
          estimatedCostUsd: p.estimatedCostUsd === null ? null : Number(p.estimatedCostUsd.toFixed(8)),
          costPerThousandUsd: p.costPerThousandUsd === null ? null : Number(p.costPerThousandUsd.toFixed(4)),
          timeouts: p.timeouts,
          errors: p.errors,
        },
      ];
    }),
  );
  const doc = {
    runId: report.metadata.runId,
    ...(report.metadata.variant ? { variant: report.metadata.variant } : {}),
    seed: report.metadata.seed,
    fixtureCount: report.metadata.fixtureCount,
    baselineCalibrationFpr:
      report.baselineCalibrationFpr.value === null
        ? null
        : `${report.baselineCalibrationFpr.numerator}/${report.baselineCalibrationFpr.denominator}`,
    providers: providersMap,
    holdoutDisagreements: report.disagreements.map((d) => `${d.fixtureId}/${d.provider}`),
  };
  return `# yaml-language-server: $schema=../../schemas/metrics.schema.json\n${Bun.YAML.stringify(doc, null, 2).trimEnd()}\n`;
}

/**
 * Writes `metrics.yaml`, using exclusive-create (`wx`) unless `overwrite` is explicitly true.
 */
export async function writeMetricsYaml(
  path: string,
  yaml: string,
  options?: { overwrite?: boolean },
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, yaml, { encoding: "utf8", flag: options?.overwrite ? "w" : "wx" });
}

function summarizeProvider(
  metadata: RunMetadata,
  rows: ResultRow[],
  provider: ProviderId,
  threshold: number | null,
): ProviderMetrics {
  const providerRows = rows.filter((row) => row.provider === provider);
  const allSuccesses = providerRows.filter((row) => row.status === "ok" && row.score !== null);
  const { recall, fpr } = metricsAt(rows, provider, "all", threshold);
  const hardNegatives = allSuccesses.filter((row) => row.label === "legitimate" && row.difficulty === "hard_negative");
  const baselineByFixture = new Map(
    rows
      .filter((row) => row.provider === BASELINE_ID && row.status === "ok")
      .map((row) => [row.fixtureId, row]),
  );
  const deltas = provider === BASELINE_ID
    ? []
    : allSuccesses
        .flatMap((row) => {
          const baseline = baselineByFixture.get(row.fixtureId);
          return baseline ? [row.elapsedMs - baseline.elapsedMs] : [];
        });
  const completed = providerRows.filter((row) => row.status === "ok").length;
  const unknownCostRows = providerRows.filter((row) => row.cost.usd === null).length;
  const cost =
    unknownCostRows === 0
      ? providerRows.reduce((sum, row) => sum + (row.cost.usd ?? 0), 0)
      : null;
  return {
    provider,
    model: metadata.providers.find((entry) => entry.id === provider)?.model ?? provider,
    threshold,
    coverage: {
      numerator: completed,
      denominator: providerRows.length,
      value: providerRows.length ? completed / providerRows.length : null,
      low: null,
      high: null,
    },
    phishingRecall: recall,
    falsePositiveRate: fpr,
    hardNegativeFalsePositiveRate:
      threshold === null
        ? rateUnavailable(hardNegatives.length)
        : rate(hardNegatives.filter((row) => row.score! >= threshold).length, hardNegatives.length),
    p50Ms: percentile(allSuccesses.map((row) => row.elapsedMs), 0.5),
    p95Ms: percentile(allSuccesses.map((row) => row.elapsedMs), 0.95),
    pairedMedianDeltaMs: median(deltas),
    estimatedCostUsd: cost,
    costPerThousandUsd: cost !== null && completed > 0 ? (cost / completed) * 1000 : null,
    unknownCostRows,
    timeouts: providerRows.filter((row) => row.status === "timeout").length,
    errors: providerRows.filter((row) => row.status !== "ok" && row.status !== "timeout").length,
  };
}

function metricsAt(
  rows: ResultRow[],
  provider: ProviderId,
  split: FixtureSplit | "all",
  threshold: number | null,
) {
  const completed = rows.filter(
    (row) => row.provider === provider && (split === "all" || row.split === split) && row.status === "ok" && row.score !== null,
  );
  const phishing = completed.filter((row) => row.label === "phishing");
  const legitimate = completed.filter((row) => row.label === "legitimate");
  if (threshold === null) {
    return { recall: rateUnavailable(phishing.length), fpr: rateUnavailable(legitimate.length) };
  }
  return {
    recall: rate(phishing.filter((row) => row.score! >= threshold).length, phishing.length),
    fpr: rate(legitimate.filter((row) => row.score! >= threshold).length, legitimate.length),
  };
}

function rate(numerator: number, denominator: number): RateEstimate {
  if (denominator === 0) return { numerator, denominator, value: null, low: null, high: null };
  const z = 1.959963984540054;
  const p = numerator / denominator;
  const n = denominator;
  const center = (p + (z * z) / (2 * n)) / (1 + (z * z) / n);
  const margin = (z * Math.sqrt((p * (1 - p) + (z * z) / (4 * n)) / n)) / (1 + (z * z) / n);
  return { numerator, denominator, value: p, low: Math.max(0, center - margin), high: Math.min(1, center + margin) };
}

function rateUnavailable(denominator: number): RateEstimate {
  return { numerator: 0, denominator, value: null, low: null, high: null };
}

function buildDisagreements(rows: ResultRow[], providers: ProviderMetrics[]) {
  const baselineSummary = providers.find((provider) => provider.provider === BASELINE_ID);
  if (!baselineSummary || baselineSummary.threshold === null) return [];
  const baselineThreshold = baselineSummary.threshold;
  const baseline = new Map(
    rows
      .filter(
        (row) =>
          row.provider === BASELINE_ID &&
          row.split === "holdout" &&
          row.status === "ok" &&
          row.score !== null,
      )
      .map((row) => [row.fixtureId, row.score! >= baselineThreshold]),
  );
  return providers
    .filter((provider) => provider.provider !== BASELINE_ID && provider.threshold !== null)
    .flatMap((provider) =>
      rows
        .filter(
          (row) =>
            row.provider === provider.provider &&
            row.split === "holdout" &&
            row.status === "ok" &&
            row.score !== null &&
            baseline.has(row.fixtureId) &&
            (row.score >= provider.threshold!) !== baseline.get(row.fixtureId),
        )
        .map((row) => ({ fixtureId: row.fixtureId, provider: provider.provider })),
    );
}

function thresholdFor(provider: ProviderId, metrics: ProviderMetrics[]): number | null {
  return metrics.find((entry) => entry.provider === provider)?.threshold ?? null;
}

function flaggedCount(
  completed: ResultRow[],
  providers: ProviderMetrics[],
): number | null {
  let flagged = 0;
  for (const row of completed) {
    const threshold = thresholdFor(row.provider, providers);
    if (threshold === null) return null;
    if (row.score !== null && row.score >= threshold) flagged += 1;
  }
  return flagged;
}

function percentile(values: number[], percentileRank: number): number | null {
  if (values.length === 0) return null;
  const ordered = [...values].sort((a, b) => a - b);
  const index = Math.ceil(percentileRank * ordered.length) - 1;
  return ordered[Math.max(0, index)] ?? null;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const ordered = [...values].sort((a, b) => a - b);
  const midpoint = Math.floor(ordered.length / 2);
  return ordered.length % 2 === 1
    ? ordered[midpoint]!
    : (ordered[midpoint - 1]! + ordered[midpoint]!) / 2;
}

function parseCompactRecord(line: string, lineNumber: number): CompactResultRecord {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch (error) {
    const detail = error instanceof Error ? `: ${error.message}` : "";
    throw new Error(`Invalid results.jsonl at line ${lineNumber}${detail}`);
  }
  const parsed = CompactResultSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(
      `Invalid results.jsonl at line ${lineNumber} (${issue?.path.join(".") || "root"}): ${issue?.message ?? "validation failed"}`,
    );
  }
  const expectedKey = `${parsed.data.fixtureId}/${parsed.data.provider}`;
  if (parsed.data.key !== expectedKey) {
    throw new Error(
      `Invalid results.jsonl at line ${lineNumber}: key mismatch: expected ${expectedKey}, got ${parsed.data.key}`,
    );
  }
  return parsed.data;
}

function assertSupportedBaseline(metadata: RunMetadata, rows: ResultRow[]): void {
  const supported = new Set<string>(PROVIDER_IDS);
  for (const provider of metadata.providers) {
    if (!supported.has(provider.id)) {
      throw new Error(`Unsupported provider "${provider.id}" in run metadata.`);
    }
  }
  for (const row of rows) {
    if (!supported.has(row.provider)) {
      throw new Error(`Result references unsupported provider "${row.provider}".`);
    }
  }
  if (metadata.providers.length === 0) {
    throw new Error("Unsupported or missing providers: run metadata must include at least one provider.");
  }
}

function validateSavedRows(metadata: RunMetadata, rows: ResultRow[]): void {
  assertSupportedBaseline(metadata, rows);
  const expectedRows = metadata.fixtureCount * metadata.providers.length;
  if (rows.length !== expectedRows) {
    throw new Error(`Run is truncated or incomplete: expected ${expectedRows} result rows, found ${rows.length}.`);
  }
  const providerIds = new Set(metadata.providers.map((provider) => provider.id));
  if (providerIds.size !== metadata.providers.length) {
    throw new Error("Run metadata contains duplicate provider IDs.");
  }
  const seenPairs = new Set<string>();
  const fixtureIdsByProvider = new Map<ProviderId, Set<string>>();
  const fixtureFacts = new Map<string, { split: FixtureSplit; label: FixtureLabel }>();
  for (const row of rows) {
    if (row.runId !== metadata.runId) {
      throw new Error(`Result ${row.fixtureId}/${row.provider} has run ID ${row.runId}, expected ${metadata.runId}.`);
    }
    if (!providerIds.has(row.provider)) {
      throw new Error(`Result references unknown provider ${row.provider}.`);
    }
    const pair = `${row.provider}\0${row.fixtureId}`;
    if (seenPairs.has(pair)) {
      throw new Error(`Duplicate saved row for fixture ${row.fixtureId} and provider ${row.provider}.`);
    }
    seenPairs.add(pair);
    const ids = fixtureIdsByProvider.get(row.provider) ?? new Set<string>();
    ids.add(row.fixtureId);
    fixtureIdsByProvider.set(row.provider, ids);
    const previous = fixtureFacts.get(row.fixtureId);
    if (previous && (previous.split !== row.split || previous.label !== row.label)) {
      throw new Error(`Fixture ${row.fixtureId} has inconsistent split or label across providers.`);
    }
    fixtureFacts.set(row.fixtureId, { split: row.split, label: row.label });
  }
  const firstProvider = metadata.providers[0]?.id;
  const canonicalIds = firstProvider === undefined ? undefined : fixtureIdsByProvider.get(firstProvider);
  if (!canonicalIds || canonicalIds.size !== metadata.fixtureCount) {
    throw new Error(`Run must contain exactly ${metadata.fixtureCount} unique fixtures per provider.`);
  }
  for (const provider of providerIds) {
    const ids = fixtureIdsByProvider.get(provider);
    if (
      !ids ||
      ids.size !== metadata.fixtureCount ||
      [...ids].some((fixtureId) => !canonicalIds.has(fixtureId))
    ) {
      throw new Error(`Result fixture set is incomplete or inconsistent for provider ${provider}.`);
    }
  }
}

function formatRate(rate: RateEstimate, includeUncertainty = true): string {
  if (rate.value === null) return `n/a (n=${rate.denominator})`;
  const percent = (rate.value * 100).toFixed(1);
  const uncertainty =
    includeUncertainty && rate.low !== null && rate.high !== null
      ? ` (${(rate.low * 100).toFixed(1)}–${(rate.high * 100).toFixed(1)}% 95% CI)`
      : "";
  return `${rate.numerator}/${rate.denominator}, ${percent}%${uncertainty}`;
}

function formatNumber(value: number | null, digits = 2): string {
  return value === null || !Number.isFinite(value) ? "n/a" : value.toFixed(digits);
}

function formatSignedNumber(value: number | null, digits = 2): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  const prefix = value > 0 ? "+" : "";
  return `${prefix}${value.toFixed(digits)}`;
}

function formatSignedInt(value: number): string {
  return value > 0 ? `+${value}` : `${value}`;
}

function formatSignedDelta(current: number | null, baseline: number | null, digits = 2): string {
  if (current === null || baseline === null || !Number.isFinite(current) || !Number.isFinite(baseline)) {
    return "n/a";
  }
  const diff = current - baseline;
  const prefix = diff > 0 ? "+" : "";
  return `${prefix}${diff.toFixed(digits)}`;
}

function formatSignedUsdDelta(current: number | null, baseline: number | null, digits = 4): string {
  if (current === null || baseline === null || !Number.isFinite(current) || !Number.isFinite(baseline)) {
    return "n/a";
  }
  const diff = current - baseline;
  const sign = diff > 0 ? "+" : diff < 0 ? "-" : "";
  return `${sign}$${Math.abs(diff).toFixed(digits)}`;
}

function formatThreshold(value: number | null): string {
  return value === null ? "unavailable" : value.toFixed(4).replace(/0+$/, "").replace(/\.$/, "");
}

function isBenchmarkReport(
  value: BenchmarkReport | { metadata: RunMetadata; rows: ResultRow[] },
): value is BenchmarkReport {
  return "providers" in value && "baselineCalibrationFpr" in value;
}

function renderBaselineDeltas(report: BenchmarkReport, baseline: BenchmarkReport): string[] {
  const rows: string[] = [];
  for (const provider of report.providers) {
    if (provider.provider === BASELINE_ID) continue;
    const base = baseline.providers.find((b) => b.provider === provider.provider);
    if (!base) continue;
    const missesDelta =
      provider.phishingRecall.value !== null && base.phishingRecall.value !== null
        ? (() => {
            const curMisses = provider.phishingRecall.denominator - provider.phishingRecall.numerator;
            const baseMisses = base.phishingRecall.denominator - base.phishingRecall.numerator;
            return `${formatSignedInt(curMisses - baseMisses)} (${baseMisses} -> ${curMisses})`;
          })()
        : "n/a";
    const fpDelta =
      provider.falsePositiveRate.value !== null && base.falsePositiveRate.value !== null
        ? (() => {
            const curFp = provider.falsePositiveRate.numerator;
            const baseFp = base.falsePositiveRate.numerator;
            return `${formatSignedInt(curFp - baseFp)} (${baseFp} -> ${curFp})`;
          })()
        : "n/a";
    const p50Delta = formatSignedDelta(provider.p50Ms, base.p50Ms, 2);
    const p95Delta = formatSignedDelta(provider.p95Ms, base.p95Ms, 2);
    const costDelta = formatSignedUsdDelta(provider.costPerThousandUsd, base.costPerThousandUsd, 4);
    rows.push(`| ${provider.provider} | ${missesDelta} | ${fpDelta} | ${p50Delta} | ${p95Delta} | ${costDelta} |`);
  }
  return rows;
}

function renderPromptDetails(metadata: RunMetadata): string[] {
  const variant = metadata.variant ?? "trial1";
  const providerIds = metadata.providers.map((p) => p.id);
  const hasFlashLite = providerIds.includes(BASELINE_ID);
  const challengers = providerIds.filter((id) => id !== BASELINE_ID);
  const sample = emailText({
    sender: "<fixture sender>",
    recipientCount: "<fixture recipientCount>" as unknown as number,
    subject: "<fixture subject>",
    body: "<fixture body>",
  });

  const lines = [
    "<details>",
    `<summary>Exact prompts and email framing (variant \`${variant}\`)</summary>`,
    "",
    "#### Shared email input",
    "",
    "```text",
    sample,
    "```",
  ];

  if (hasFlashLite) {
    lines.push("", "#### Flash-Lite system instruction (`gemini-flash-lite`)", "", "```text", LLM_PROMPT, "```");
  }

  if (challengers.length > 0) {
    const label = challengers.join(", ");
    const questions = decisionQuestions(variant);
    const names = questions.map((q) => `\`${q.name}\``).join(", ");
    lines.push(
      "",
      questions.length > 1
        ? `#### Decision questions (\`${label}\`, ${questions.length} questions aggregated with \`max\`: ${names})`
        : `#### Decision question (\`${label}\`, 1 question: ${names})`,
    );
    for (const q of questions) {
      if (questions.length > 1) lines.push("", `Question \`${q.name}\`:`);
      lines.push("", "```text", q.instructions, "```");
    }
  }

  lines.push("", "</details>");
  return lines;
}
