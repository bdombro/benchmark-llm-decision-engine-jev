#!/usr/bin/env bun
import { basename, resolve } from "node:path";
import { parsePromptVariant } from "./prompt";
import {
  buildReport,
  combineBaselineRun,
  loadRun,
  renderMetricsYaml,
  renderReport,
  syncReportIntoReadme,
  writeMetricsYaml,
  writeReport,
} from "./report";
import { defaultOutputPath, runBenchmark } from "./runner";

const benchmarkDirectory = resolve(import.meta.dir, "..");
const [command, ...args] = process.argv.slice(2);

try {
  if (command === "run") {
    const options = parseArgs(args);
    const fixtureFile = required(options, "fixtures");
    const seed = integer(options.seed ?? "20261203", "seed");
    if (seed < 0) throw new Error("Invalid --seed: expected a non-negative integer.");
    const timeoutMs = integer(options["timeout-ms"] ?? "30000", "timeout-ms");
    if (timeoutMs < 1 || timeoutMs > 2_147_483_647) throw new Error("Invalid --timeout-ms: expected a positive 32-bit integer.");
    const variant = parsePromptVariant(options.variant);
    const outputFile = options.output ? resolve(options.output) : defaultOutputPath(benchmarkDirectory);
    const {
      createProviders,
      parseProviderAllowlist,
      readProviderConfiguration,
      requiredEnvVarsForProviders,
    } = await import("./providers");
    const selectedProviderIds = parseProviderAllowlist(options.providers);
    const missing = requiredEnvVarsForProviders(selectedProviderIds)
      .filter((name) => !process.env[name]?.trim());
    if (missing.length) throw new Error(`Not starting a paid run: missing ${missing.join(", ")}.`);
    const configuration = readProviderConfiguration(process.env);
    const providers = createProviders({ timeoutMs, fetch: globalThis.fetch }, configuration, selectedProviderIds, variant);
    const metadata = await runBenchmark({ fixtureFile, outputFile, providers, seed, variant });
    process.stdout.write(
      `Saved ${metadata.fixtureCount * providers.length} attempts to ${outputFile} (run ${metadata.runId}).\n`,
    );
  } else if (command === "report") {
    const options = parseArgs(args);
    const inputFile = required(options, "input");
    const loaded = await loadRun(inputFile);
    const baselineLoaded = options.baseline ? await loadRun(resolve(options.baseline)) : undefined;
    const combined = baselineLoaded ? combineBaselineRun(baselineLoaded, loaded) : loaded;
    const report = buildReport(combined.metadata, combined.rows);
    const markdown = renderReport(report, baselineLoaded ? { baseline: baselineLoaded } : undefined);
    if (options.metrics) {
      await writeMetricsYaml(resolve(options.metrics), renderMetricsYaml(report));
    }
    if (options.readme) {
      const readmePath = resolve(options.readme);
      const status = await syncReportIntoReadme(readmePath, markdown, { updateExisting: true });
      process.stdout.write(`Synced report into ${readmePath} (${status}).\n`);
    } else if (options.output) {
      const outputPath = resolve(options.output);
      if (basename(outputPath).toLowerCase() === "readme.md") {
        const status = await syncReportIntoReadme(outputPath, markdown, { updateExisting: true });
        process.stdout.write(`Synced report into ${outputPath} (${status}).\n`);
      } else {
        await writeReport(outputPath, markdown);
        process.stdout.write(`Saved report to ${outputPath}.\n`);
      }
    } else {
      process.stdout.write(markdown);
    }
  } else {
    process.stdout.write(help());
    if (command && command !== "help" && command !== "--help" && command !== "-h") process.exitCode = 2;
  }
} catch (error) {
  process.stderr.write(`Error: ${error instanceof Error ? error.message : "unknown failure"}\n`);
  process.exitCode = 1;
}

function parseArgs(args: string[]): Record<string, string> {
  const options: Record<string, string> = {};
  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    if (!key?.startsWith("--")) throw new Error(`Unexpected argument: ${key ?? ""}`);
    const value = args[index + 1];
    if (!value || value.startsWith("--")) throw new Error(`Missing value for ${key}`);
    options[key.slice(2)] = value;
    index += 1;
  }
  return options;
}

function required(options: Record<string, string>, name: string): string {
  const value = options[name];
  if (!value) throw new Error(`Missing --${name}`);
  return resolve(value);
}

function integer(value: string, name: string): number {
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new Error(`${name} must be an integer`);
  return parsed;
}

function help(): string {
  return `Email phishing benchmark

Commands:
  bun run benchmark run --fixtures <fixtures.json|jsonl> [--providers gemini-flash-lite,jev,openai-decisions,gemini-decision] [--variant trial1|trial2|trial3] [--output runs/<name>/results.jsonl] [--seed 20261203] [--timeout-ms 30000]
  bun run benchmark report --input <results.jsonl> [--baseline <trial1/results.jsonl>] [--metrics runs/<name>/metrics.yaml] [--readme runs/<name>/README.md] [--output <path>]

The run command makes one non-retried attempt per selected provider and fixture, stripes requests by email,
requires API keys only for selected providers, and never fetches content URLs. Raw rows default beneath benchmark/runs/.
`;
}
