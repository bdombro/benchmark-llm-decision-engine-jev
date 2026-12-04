import { appendFile, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import { loadFixtures } from "./fixtures";
import { RunYamlSchema } from "./schemas";
import type {
  CompactResultRecord,
  PriceMetadata,
  Provider,
  ProviderId,
  ResultRow,
  RunMetadata,
} from "./types";

const BENCHMARK_DIR = resolve(import.meta.dir, "..");

/** Inputs for a single sequential-by-email, concurrent-by-provider run. */
export interface RunOptions {
  /** JSON/JSONL fixture manifest. */
  fixtureFile: string;
  /** New `results.jsonl` output path; existing files are refused to prevent duplicate attempts. */
  outputFile: string;
  /** Optional `run.yaml` path (defaults to `run.yaml` next to `outputFile`). */
  runFile?: string;
  /** Four contenders called concurrently for each fixture. */
  providers: readonly Provider[];
  /** Deterministic shuffle seed. */
  seed: number;
  /** Optional prompt/request variant recorded in `run.yaml`. */
  variant?: RunMetadata["variant"];
}

/**
 * Runs one attempt per provider/fixture while preserving the email-stripe concurrency contract.
 * Writes `run.yaml` up front and streams compact keyed rows to `results.jsonl`.
 */
export async function runBenchmark(options: RunOptions): Promise<RunMetadata> {
  const fixtureFile = resolve(options.fixtureFile);
  const outputFile = resolve(options.outputFile);
  const runFile = options.runFile ? resolve(options.runFile) : resolve(dirname(outputFile), "run.yaml");
  if (await exists(outputFile)) throw new Error(`Refusing to overwrite saved attempts: ${outputFile}`);
  if (await exists(runFile)) throw new Error(`Refusing to overwrite saved run metadata: ${runFile}`);
  const { fixtures, directory } = await loadFixtures(fixtureFile);
  const ordered = shuffle(fixtures, options.seed);
  const runId = `${new Date().toISOString().replace(/[:.]/g, "-")}-${options.seed}`;
  const storedFixtureFile = relative(BENCHMARK_DIR, fixtureFile).startsWith("..")
    ? fixtureFile
    : relative(BENCHMARK_DIR, fixtureFile);
  const metadata: RunMetadata = {
    runId,
    startedAt: new Date().toISOString(),
    seed: options.seed,
    fixtureFile: storedFixtureFile,
    fixtureCount: ordered.length,
    ...(options.variant ? { variant: options.variant } : {}),
    providers: options.providers.map((provider) => {
      const price = (provider as { price?: PriceMetadata }).price;
      return {
        id: provider.id,
        model: provider.requestedModel,
        transport: provider.transport,
        ...(price ? { price } : {}),
      };
    }),
  };
  await mkdir(dirname(outputFile), { recursive: true });
  await writeRunYaml(runFile, metadata);
  await writeFile(outputFile, "", { flag: "wx" });
  for (const fixture of ordered) {
    const rows = await Promise.all(
      options.providers.map((provider) => provider.classify(fixture, directory, runId)),
    );
    for (const row of rows) await appendResult(outputFile, row);
    const fatal = rows.find(isFatalBlockerRow);
    if (fatal) {
      throw new Error(
        `Halting run immediately on ${fatal.provider} (${fatal.status}): ${fatal.error ?? "fatal blocker"}. Partial results preserved at ${outputFile}.`,
      );
    }
  }
  return metadata;
}

/** Converts an in-memory `ResultRow` into its compact, keyed JSONL representation. */
export function toCompactResultRecord(row: ResultRow): CompactResultRecord {
  const subScores = isSubScores(row.metadata.subScores) ? row.metadata.subScores : undefined;
  return {
    key: row.key || `${row.fixtureId}/${row.provider}`,
    fixtureId: row.fixtureId,
    provider: row.provider,
    status: row.status,
    score: row.score,
    elapsedMs: row.elapsedMs,
    ...(row.usage ? {
      inputTokens: row.usage.inputTokens,
      outputTokens: row.usage.outputTokens,
      ...(row.usage.reasoningTokens !== null ? { reasoningTokens: row.usage.reasoningTokens } : {}),
      ...(row.usage.totalTokens !== null ? { totalTokens: row.usage.totalTokens } : {}),
    } : {}),
    ...(row.cost.usd !== null ? { costUsd: row.cost.usd } : {}),
    ...(row.cost.kind === "unavailable" && row.cost.reason ? { costReason: row.cost.reason } : {}),
    ...(subScores ? { subScores } : {}),
    ...(row.categories.length > 0 ? { categories: row.categories } : {}),
    ...(row.error !== null ? { error: row.error } : {}),
  };
}

/** Serializes `RunMetadata` as clean YAML for `run.yaml`. */
export function serializeRunYaml(metadata: RunMetadata): string {
  const providersMap = Object.fromEntries(
    metadata.providers.map((provider) => [
      provider.id,
      {
        model: provider.model,
        transport: provider.transport,
        ...(provider.price ? { price: provider.price } : {}),
      },
    ]),
  );
  const doc = {
    runId: metadata.runId,
    startedAt: metadata.startedAt,
    seed: metadata.seed,
    fixtureFile: metadata.fixtureFile,
    fixtureCount: metadata.fixtureCount,
    ...(metadata.variant ? { variant: metadata.variant } : {}),
    providers: providersMap,
  };
  return `# yaml-language-server: $schema=../../schemas/run.schema.json\n${Bun.YAML.stringify(doc, null, 2).trimEnd()}\n`;
}

/** Parses and validates a `run.yaml` file into `RunMetadata`. */
export async function readRunYaml(runFile: string): Promise<RunMetadata> {
  const raw = await readFile(runFile, "utf8");
  const parsed = Bun.YAML.parse(raw) as Record<string, unknown> | null;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid run.yaml in ${runFile}`);
  }
  const validated = RunYamlSchema.safeParse(parsed);
  if (!validated.success) {
    const issue = validated.error.issues[0];
    throw new Error(`Invalid run.yaml (${issue?.path.join(".") || "root"}): ${issue?.message ?? "validation failed"}`);
  }
  const data = validated.data;
  const providers: RunMetadata["providers"] = Object.entries(data.providers).map(([id, entry]) => ({
    id: id as ProviderId,
    model: entry.model,
    transport: entry.transport,
    ...(entry.price ? { price: entry.price } : {}),
  }));
  return {
    runId: data.runId,
    startedAt: data.startedAt,
    seed: data.seed,
    fixtureFile: data.fixtureFile,
    fixtureCount: data.fixtureCount,
    ...(data.variant ? { variant: data.variant } : {}),
    providers,
  };
}

/** Writes `run.yaml` without overwriting an existing artifact. */
export async function writeRunYaml(runFile: string, metadata: RunMetadata): Promise<void> {
  await mkdir(dirname(runFile), { recursive: true });
  await writeFile(runFile, serializeRunYaml(metadata), { encoding: "utf8", flag: "wx" });
}

function isFatalBlockerRow(row: ResultRow): boolean {
  if (row.status === "configuration") return true;
  if (row.status === "http" && typeof row.error === "string") {
    return row.error.startsWith("401 ") || row.error.startsWith("403 ");
  }
  return false;
}

/**
 * Atomically appendable row shape used by the runner and focused smoke tests.
 * @param outputFile Existing `results.jsonl` run path.
 * @param result One provider/fixture result.
 */
export async function appendResult(outputFile: string, result: ResultRow): Promise<void> {
  await appendFile(outputFile, `${JSON.stringify(toCompactResultRecord(result))}\n`, "utf8");
}

/**
 * Deterministic Fisher-Yates shuffle used once before a run.
 * @param fixtures Frozen input fixtures.
 * @param seed Recorded 32-bit integer seed.
 * @returns New array in reproducible pseudo-random order.
 */
export function shuffle<T>(fixtures: readonly T[], seed: number): T[] {
  const random = mulberry32(seed >>> 0);
  const result = [...fixtures];
  for (let index = result.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(random() * (index + 1));
    const value = result[index]!;
    result[index] = result[swap]!;
    result[swap] = value;
  }
  return result;
}

/**
 * Generates a safe default run path under the ignored raw-output directory.
 * @param benchmarkDirectory Benchmark package directory.
 * @param timestamp Injectable timestamp for deterministic command tests.
 * @returns `runs/`-scoped JSONL output path.
 */
export function defaultOutputPath(benchmarkDirectory: string, timestamp = new Date()): string {
  const name = `run-${timestamp.toISOString().replace(/[:.]/g, "-")}`;
  return resolve(benchmarkDirectory, "runs", name, "results.jsonl");
}

function isSubScores(value: unknown): value is Readonly<Record<string, number>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function exists(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null)) !== null;
}

function mulberry32(seed: number): () => number {
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value = value + Math.imul(value ^ (value >>> 7), 61 | value) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}
