import { stat } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { FetchFunction } from "./provider-base";
import {
  createProviders,
  readProviderConfiguration,
  requiredEnvVarsForProviders,
} from "./providers";
import {
  buildReport,
  combineBaselineRun,
  loadRun,
  renderMetricsYaml,
  renderReport,
  syncReportIntoReadme,
  writeMetricsYaml,
} from "./report";
import { runBenchmark } from "./runner";
import type { PromptVariant, ProviderId } from "./types";

const DEFAULT_SEED = 20261203;
const DEFAULT_TIMEOUT_MS = 30_000;

/** Declarative specification for one named trial run. */
export interface RunSpec {
  /** Short identifier used in logs and `--only` filtering. */
  name: string;
  /** Fixture file path relative to `benchmark/`. */
  fixtureFile: string;
  /** Providers invoked in this run. */
  providers: readonly ProviderId[];
  /** Prompt variant passed to `createProviders`. */
  variant: PromptVariant;
  /** `results.jsonl` output path relative to the runs root (sibling `run.yaml` is written automatically). */
  outputFile: string;
  /** Generated `metrics.yaml` path relative to the runs root (defaults to sibling `metrics.yaml`). */
  metricsFile?: string;
  /** Target `README.md` path relative to the runs root (defaults to sibling `README.md`). */
  readmeFile?: string;
  /** Optional baseline `results.jsonl` relative to the runs root for combined reporting. */
  baselineFile?: string;
  /** Deterministic shuffle seed (defaults to `20261203`). */
  seed?: number;
  /** Per-request timeout in ms (defaults to `30000`). */
  timeoutMs?: number;
}

/** Options accepted by `executeRunSpec`, shared across run entrypoints. */
export interface RunEntryOptions {
  /** Destination runs directory (defaults to `benchmark/runs`). */
  outDir?: string;
  /** Skip network calls and file writes, reporting what would happen. */
  dryRun?: boolean;
  /** Regenerate derived `metrics.yaml` and marker-bounded `README.md` report sections without re-running providers. */
  refreshReports?: boolean;
  /** Override shuffle seed. */
  seed?: number;
  /** Override timeout in ms. */
  timeoutMs?: number;
  /** Explicit baseline JSONL path for combined reporting. */
  baseline?: string;
  /** Environment variables (defaults to `process.env`). */
  env?: Readonly<Record<string, string | undefined>>;
  /** Custom fetch implementation for offline tests. */
  fetch?: FetchFunction;
}

/** Outcome of executing or dry-running a `RunSpec`. */
export interface RunExecutionResult {
  /** Short run identifier from `RunSpec.name`. */
  name: string;
  /** Resolved path to `results.jsonl`. */
  outputPath: string;
  /** Resolved path to `metrics.yaml`. */
  metricsPath: string;
  /** Resolved path to `README.md`. */
  readmePath: string;
  /** Whether the provider run executed, was skipped because `results.jsonl` exists, or would run/skip in dry-run. */
  runStatus: "ran" | "skipped" | "would_run" | "would_skip";
  /** Whether `metrics.yaml` was written, updated, skipped, or would write/update/skip in dry-run. */
  metricsStatus: "wrote" | "updated" | "skipped" | "would_write" | "would_update" | "would_skip";
  /** Whether `README.md` was written, updated, skipped, or would write/update/skip in dry-run. */
  readmeStatus: "wrote" | "updated" | "skipped" | "would_write" | "would_update" | "would_skip";
  /** Required provider environment variables missing when `results.jsonl` does not yet exist. */
  missingEnvVars: string[];
}

/** Parsed CLI flags for `runs/<name>/run.ts` and `scripts/run-all.ts`. */
export interface ParsedEntryArgs extends RunEntryOptions {
  /** Optional list of run names from `--only` to filter execution. */
  only?: string[];
}

/** Parses CLI flags shared by `runs/<name>/run.ts` and `scripts/run-all.ts`. */
export function parseRunScriptArgs(argv: readonly string[]): ParsedEntryArgs {
  const options: ParsedEntryArgs = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    if (flag === "--refresh-reports") {
      options.refreshReports = true;
      continue;
    }
    if (!flag?.startsWith("--")) throw new Error(`Unexpected argument: ${flag ?? ""}`);
    const value = argv[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${flag}`);
    if (flag === "--out-dir") options.outDir = value;
    else if (flag === "--baseline") options.baseline = value;
    else if (flag === "--seed") options.seed = parsePositiveInt(value, "seed");
    else if (flag === "--timeout-ms") options.timeoutMs = parsePositiveInt(value, "timeout-ms");
    else if (flag === "--only") {
      options.only = value.split(",").map((item) => item.trim()).filter(Boolean);
      if (options.only.length === 0) throw new Error("--only requires at least one run name.");
    } else {
      throw new Error(`Unknown flag: ${flag}`);
    }
    index += 1;
  }
  return options;
}

/** Executes one run spec safely: skips existing JSONLs/reports, never overwrites saved data. */
export async function executeRunSpec(
  spec: RunSpec,
  options: RunEntryOptions = {},
): Promise<RunExecutionResult> {
  const benchmarkDir = resolve(import.meta.dir, "..");
  const defaultRunsDir = resolve(benchmarkDir, "runs");
  const outDir = options.outDir ? resolve(options.outDir) : defaultRunsDir;
  const fixturePath = resolve(benchmarkDir, spec.fixtureFile);
  const outputPath = resolve(outDir, spec.outputFile);
  const metricsPath = spec.metricsFile
    ? resolve(outDir, spec.metricsFile)
    : resolve(dirname(outputPath), "metrics.yaml");
  const readmePath = spec.readmeFile
    ? resolve(outDir, spec.readmeFile)
    : resolve(dirname(outputPath), "README.md");
  const seed = options.seed ?? spec.seed ?? DEFAULT_SEED;
  const timeoutMs = options.timeoutMs ?? spec.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const env = options.env ?? process.env;
  const dryRun = options.dryRun ?? false;
  const refreshReports = options.refreshReports ?? false;

  const outputExists = await exists(outputPath);
  const metricsExists = await exists(metricsPath);
  const readmeExists = await exists(readmePath);
  const missingEnvVars = outputExists
    ? []
    : requiredEnvVarsForProviders(spec.providers).filter((name) => !env[name]?.trim());

  if (dryRun) {
    return {
      name: spec.name,
      outputPath,
      metricsPath,
      readmePath,
      runStatus: outputExists ? "would_skip" : "would_run",
      metricsStatus: !metricsExists ? "would_write" : refreshReports ? "would_update" : "would_skip",
      readmeStatus: !readmeExists ? "would_write" : refreshReports ? "would_update" : "would_skip",
      missingEnvVars,
    };
  }

  let runStatus: RunExecutionResult["runStatus"] = "skipped";
  if (!outputExists) {
    if (missingEnvVars.length > 0) {
      throw new Error(`Not starting ${spec.name}: missing ${missingEnvVars.join(", ")}.`);
    }
    const providers = createProviders(
      { timeoutMs, fetch: options.fetch ?? globalThis.fetch },
      readProviderConfiguration(env),
      spec.providers,
      spec.variant,
    );
    await runBenchmark({
      fixtureFile: fixturePath,
      outputFile: outputPath,
      providers,
      seed,
      variant: spec.variant,
    });
    runStatus = "ran";
  }

  let metricsStatus: RunExecutionResult["metricsStatus"] = "skipped";
  let readmeStatus: RunExecutionResult["readmeStatus"] = "skipped";
  if (!metricsExists || !readmeExists || refreshReports) {
    const loaded = await loadRun(outputPath);
    const baselinePath = await resolveBaselinePath(spec, outDir, defaultRunsDir, options.baseline);
    const baselineLoaded = baselinePath ? await loadRun(baselinePath) : undefined;
    const combined = baselineLoaded ? combineBaselineRun(baselineLoaded, loaded) : loaded;
    const report = buildReport(combined.metadata, combined.rows);
    if (!metricsExists || refreshReports) {
      await writeMetricsYaml(metricsPath, renderMetricsYaml(report), {
        overwrite: metricsExists && refreshReports,
      });
      metricsStatus = metricsExists ? "updated" : "wrote";
    }
    readmeStatus = await syncReportIntoReadme(
      readmePath,
      renderReport(report, baselineLoaded ? { baseline: baselineLoaded } : undefined),
      { updateExisting: refreshReports },
    );
  }

  return {
    name: spec.name,
    outputPath,
    metricsPath,
    readmePath,
    runStatus,
    metricsStatus,
    readmeStatus,
    missingEnvVars,
  };
}

/** CLI wrapper used by each `runs/<name>/run.ts`. */
export async function runEntryCli(spec: RunSpec, argv = process.argv.slice(2)): Promise<void> {
  try {
    const options = parseRunScriptArgs(argv);
    const result = await executeRunSpec(spec, options);
    process.stdout.write(`${formatExecutionSummary(result)}\n`);
  } catch (error) {
    process.stderr.write(`Error: ${error instanceof Error ? error.message : "unknown failure"}\n`);
    process.exitCode = 1;
  }
}

/** Formats a single-line human summary of a `RunExecutionResult`. */
export function formatExecutionSummary(result: RunExecutionResult): string {
  const envNote =
    result.missingEnvVars.length > 0 ? ` (missing ${result.missingEnvVars.join(", ")})` : "";
  return `[${result.name}] run=${result.runStatus}${envNote} -> ${result.outputPath}; metrics=${result.metricsStatus}; readme=${result.readmeStatus}`;
}

async function resolveBaselinePath(
  spec: RunSpec,
  outDir: string,
  defaultRunsDir: string,
  explicitBaseline?: string,
): Promise<string | null> {
  if (explicitBaseline) return resolve(explicitBaseline);
  if (!spec.baselineFile) return null;
  const inOutDir = resolve(outDir, spec.baselineFile);
  if (await exists(inOutDir)) return inOutDir;
  const inDefaultRuns = resolve(defaultRunsDir, spec.baselineFile);
  if (await exists(inDefaultRuns)) return inDefaultRuns;
  throw new Error(
    `Missing baseline JSONL for ${spec.name}: expected ${inOutDir}. Run trial1 first or pass --baseline.`,
  );
}

function parsePositiveInt(raw: string, name: string): number {
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 2_147_483_647) {
    throw new Error(`Invalid --${name}: expected a positive 32-bit integer.`);
  }
  return parsed;
}

async function exists(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null)) !== null;
}
