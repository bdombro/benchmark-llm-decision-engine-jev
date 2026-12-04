# Benchmark architecture

This app compares phishing classifiers on a fixed set of sanitized emails. It sends each email to a few providers, saves every answer, and builds a report from the saved files. See the [README](../README.md) for results and [fixtures.md](./fixtures.md) for fixture sourcing.

## Design goals

- **Bun + TypeScript, ESM.** Scripts run directly with `bun`. The only runtime dependency is `zod`. `bun run typecheck` runs `tsc --noEmit`.
- **One attempt, no retries.** Each provider/fixture pair is called exactly once. Timeouts and errors are saved as rows. They are never turned into a benign score, and reports show them as coverage.
- **Striped execution.** Fixtures run one at a time. For each fixture, all selected providers are called concurrently, so every provider sees similar conditions.
- **Offline-safe reporting.** Reports come only from `run.yaml`, `results.jsonl`, and the fixture file. Building a report never calls a provider or reads an API key.
- **No overwrites.** Run and report writers use exclusive-create (`wx`). Existing artifacts are never replaced.
- **Zod is the single source of truth.** Types and JSON Schemas are derived from the Zod schemas.

## Directory layout

```
benchmark/
  src/                  app code
    schemas.ts          Zod schemas and constants (canonical)
    types.ts            re-exported inferred types + runtime interfaces, Provider base type
    provider-base.ts    AbstractProvider: shared one-attempt lifecycle
    providers.ts        provider factory, allowlist parsing, key scoping
    providers/          one adapter per provider (provider-*.ts)
    prompt.ts           Composer prompt loading, variant policies, email framing
    fixtures.ts         loadFixtures: parse and validate a fixture file
    runner.ts           runBenchmark, run.yaml and results.jsonl writing, seeded shuffle
    report.ts           loadRun, combineBaselineRun, buildReport, metrics/report rendering
    cli.ts              `run` and `report` commands
    run-entry.ts        RunSpec + executeRunSpec shared by per-run scripts
    *.test.ts           colocated offline tests + fixture-smoke.json
  scripts/
    fixtures.ts         prepare / build / verify (fixture acquisition)
    fixtures.test.ts    offline pipeline and sanitization tests
    sources.ts          per-source extraction, dedupe
    mime.ts             mbox splitting and MIME decoding
    sanitize.ts         address, URL, and tracker sanitization, hashing
    generate-schemas.ts writes schemas/*.schema.json
    run-all.ts          runs every spec in runs/*/run.ts
  schemas/              generated JSON Schemas (checked in)
  data/                 source lock and frozen selections used by `build`
  fixtures/             built fixture files (git-ignored)
  runs/<name>/          run.ts, run.yaml, results.jsonl, metrics.yaml, README.md
  docs/                 architecture.md and testing.md
```

`.env` holds API keys (`GEMINI_API_KEY`, `JEV_API_KEY`, `OPENAI_API_KEY`) and is git-ignored. `.env.example` lists the names. `.cache/` (raw source downloads and candidates) is also git-ignored.

## Data and schema layer

`src/schemas.ts` defines everything that gets validated or persisted:

| Zod schema | Used for |
|---|---|
| `FixtureSchema` | One input email: id, split, label, sender, subject, body, images, and so on |
| `RunYamlSchema` | `run.yaml`: run id, seed, fixture file/count, variant, and a provider/model/transport/price snapshot |
| `CompactResultSchema` | One line of `results.jsonl` |
| `MetricsYamlSchema` | `metrics.yaml` |

The same file holds the enums: `PROVIDER_IDS`, `PROMPT_VARIANTS`, `FIXTURE_LABELS`, `FIXTURE_SPLITS`, `FAILURE_KINDS`. `BASELINE_ID` is `gemini-flash-lite`.

`src/types.ts` re-exports `z.infer` types from the schemas. It also defines the runtime-only types: `ProviderUsage`, `DecisionCost`, `ProviderDecision`, `ResultRow`, `RunMetadata`, and the abstract `Provider` class. `ResultRow` is the rich in-memory row. The saved `CompactResultRecord` is a flat subset of it, and `loadRun` rebuilds a `ResultRow` by joining `run.yaml` and the fixture file.

`bun run schemas:generate` runs `scripts/generate-schemas.ts`. It calls `buildJsonSchemas()` and writes `schemas/{run,result,metrics}.schema.json` with `z.toJSONSchema`. Never edit those by hand. Each schema's `.meta()` sets its `$id`, title, and description.

`run.yaml` and `metrics.yaml` are written with a first line like `# yaml-language-server: $schema=../../schemas/run.schema.json`. Editors that use the YAML language server then validate each file against the checked-in schema. The path is relative to `runs/<name>/`.

## Provider abstraction

### Lifecycle (`src/provider-base.ts`)

`Provider` (in `types.ts`) declares `id`, `requestedModel`, `transport`, and `classify(fixture, fixtureDirectory, runId)`. `AbstractProvider` implements `classify` once for all adapters. Each call:

1. Starts a timer. It aborts the request and records a `timeout` after `timeoutMs`.
2. `prepareInput` builds the provider-visible text with `composerEmailText`. Only sender, recipient count, subject, and body go to the provider. Label, split, family, and provenance never do. It also loads local images, rejecting URLs, absolute paths, `..`, symlink escapes, and extension/MIME mismatches.
3. Calls the adapter's `decide(input, signal)`. This is the only method an adapter writes. `requestJson` makes a single fetch with `redirect: "error"`.
4. Checks the score range: 0–100 integer for Flash-Lite, 0–1 for the others.
5. Estimates cost from reported tokens and the adapter's dated price, or saves an explicit "unavailable" reason.
6. Always returns one `ResultRow`. Failures are classified as `timeout`, `configuration`, `unsupported_image`, `http`, or `response`. Error messages are sanitized so they don't quote keys or email content.

The fetch function and clock are injectable, which is how tests run without a network.

### Factory and key scoping (`src/providers.ts`)

- `parseProviderAllowlist` validates `--providers` and returns IDs in canonical order. The default is all four.
- `requiredEnvVarsForProviders` returns only the env vars the selected providers need. Flash-Lite and Gemini Decision share `GEMINI_API_KEY`.
- `readProviderConfiguration` reads the three keys without logging them.
- `createProviders` builds the selected adapters. It refuses to build Flash-Lite for any variant other than `trial1`, so later trials reuse Trial 1 Flash-Lite rows instead of re-calling it.

The CLI and run scripts check for missing keys before starting a paid run.

### Adapters (`src/providers/provider-*.ts`)

Each adapter pins a model and endpoint, sets its own public-rate `price`, and implements `decide`:

| File | Provider id | Model | API |
|---|---|---|---|
| `provider-gemini-flash-lite.ts` | `gemini-flash-lite` | `gemini-3.5-flash-lite` | Gemini `generateContent` with Composer's prompt and response schema |
| `provider-jev.ts` | `jev` | `jev-1.14.0` | TypeSafe System One, `noul` answers |
| `provider-openai-decisions.ts` | `openai-decisions` | `gpt-6-luna` | OpenAI `/v1/decisions`, `predicate` answers |
| `provider-gemini-decision.ts` | `gemini-decision` | `gemini-decision-1` | Gemini Developer API `/v1beta/decisions`, `noul` answers |

A missing key becomes a saved `configuration` failure, not a thrown error.

### Prompts (`src/prompt.ts`)

`prompt.ts` reads Composer's phishing prompt (`004.txt`), base instruction, and response schema from the sibling `composer/` repo directory at import time. Flash-Lite uses that prompt directly. The decision engines get a closed question instead, selected by `variant`:

- `trial1`: Composer's category definitions as one question.
- `trial2`: an evidence-checklist policy, still one combined question.
- `trial3`: two questions, `phishing` and `known_scam`. The score is the max of the two (the sub-scores are saved as `subScores`).

`parsePromptVariant` validates `--variant`.

## Execution and artifact pipeline

```
fixtures file ─┐
providers ─────┴─> runBenchmark ─> run.yaml + results.jsonl
                                        │
                  loadRun (+ fixtures) ─┤
                                        v
                         buildReport ─> metrics.yaml + README.md (marker-bounded section)
```

### `runBenchmark` (`src/runner.ts`)

1. Refuses to start if `results.jsonl` or `run.yaml` already exists.
2. Loads and validates fixtures, then shuffles them with a seeded Fisher–Yates (mulberry32). The seed is recorded.
3. Writes `run.yaml` first: run id, seed, fixture file and count, variant, and each provider's model, transport, and price.
4. Creates an empty `results.jsonl`. For each fixture it runs every provider concurrently, then appends one compact line per provider, keyed `<fixtureId>/<provider>`. Rows are written as they finish, so a crash leaves a partial file.
5. Halts the run if a row is a `configuration` failure or an HTTP 401/403, since the rest would fail the same way. Partial results stay on disk.

### `loadRun` (`src/report.ts`)

Reads `run.yaml`, validates each `results.jsonl` line against `CompactResultSchema` (including that the key matches `fixtureId/provider`), and joins `split`, `label`, and `difficulty` from the fixture file. Model and price come from `run.yaml`. It then rejects truncated runs, duplicate provider/fixture pairs, inconsistent fixture sets, and historical `composer-vertex` baselines.

`combineBaselineRun` lets a challenger-only run (Trial 2, Trial 3) borrow `gemini-flash-lite` rows from Trial 1. It checks that fixture counts, splits, and labels agree.

### `buildReport` (`src/report.ts`)

- Flash-Lite uses a fixed threshold of `>= 70`. Its false-positive rate on the calibration split is the limit for everyone else.
- For each challenger, `calibrateThreshold` picks, on calibration rows only, the threshold with the highest phishing recall whose false-positive rate does not exceed Flash-Lite's. It returns `null` if data is insufficient.
- Full-run metrics use both splits: coverage, recall, false-positive rate (with Wilson intervals), hard-negative false positives, p50/p95 latency, paired median latency delta against Flash-Lite, estimated cost and cost per 1,000, and timeout/error counts. Unknown cost stays unknown and is not counted as zero.
- It also lists holdout emails where a challenger disagrees with Flash-Lite, plus secondary labels (known scams, synthetic probes, unresolved).

`renderMetricsYaml` writes `metrics.yaml` (validated by `MetricsYamlSchema`). `renderReport` renders the Markdown report section (including deltas vs. baseline when provided, `<details>` prompt blocks, and limitations), and `syncReportIntoReadme` embeds it into `README.md` between `<!-- BEGIN GENERATED REPORT -->` and `<!-- END GENERATED REPORT -->` markers without overwriting surrounding narrative.

### Entry points

- `src/cli.ts` (`bun run benchmark run|report`): runs one benchmark or reports on one saved `results.jsonl`, with optional `--baseline`, `--metrics`, `--readme`, and `--output`. The default raw output goes under `runs/`.
- `src/run-entry.ts` defines `RunSpec` (fixture file, providers, variant, output paths, optional baseline) and `executeRunSpec`. It runs the benchmark only if `results.jsonl` is missing, then writes `metrics.yaml` and `README.md` only if they are missing (or updates them when `--refresh-reports` is passed). It supports `--dry-run`, `--refresh-reports`, `--out-dir`, `--seed`, `--timeout-ms`, and `--baseline`.
- `runs/<name>/run.ts` is a few lines: it exports a `spec` and calls `runEntryCli(spec)`. Specs exist for `pilot1-jev`, `pilot1-google`, `trial1`, `trial2`, and `trial3`.
- `scripts/run-all.ts` (`bun run runs:all`) imports every spec and runs them in order. `--only a,b` selects specific runs.

Because existing outputs are skipped, rerunning is safe and regenerates only what's missing. `results.jsonl` files are git-ignored, so a fresh checkout regenerates them with the right keys.

## Fixture acquisition and sanitization

Fixtures are built offline-capable from pinned public sources. The runner itself never downloads or follows links in email content.

`scripts/fixtures.ts` has three commands:

- `prepare`: verifies or downloads the artifacts listed in `data/source-lock.json` (HTTPS only, host allowlist, SHA-256 checked, cached under `.cache/raw`), extracts candidates, and writes `.cache/candidates.json`. `--offline` makes no requests. `--freeze-provisional` writes the `data/selection-*.json` files.
- `build`: reads the frozen selections, materializes fixtures, and writes `pilot.jsonl`, `provisional-full.jsonl`, `synthetic.jsonl`, `audit-manifest.json`, `ATTRIBUTION.md`, and `diversity-report.md`. Identical inputs give identical output.
- `verify`: re-checks a built directory.

Helpers: `sources.ts` extracts and dedupes candidates per source. `mime.ts` splits mbox files and decodes MIME, RFC 2047 headers, quoted-printable and base64. `sanitize.ts` strips recipient and collector addresses, tracking parameters, and opaque URL tokens, and keeps domain-mismatch evidence as inert text. Families are assigned whole to either calibration or holdout.

`src/fixtures.ts` (`loadFixtures`) is what the runner and reports use. It accepts a JSON array, `{fixtures: [...]}`, or JSONL, validates each entry with `FixtureSchema`, and rejects duplicate ids, a family that spans both splits, empty corpora, and missing image files.

## Testing and offline guarantees

Run with `bun run --no-env-file typecheck` and `bun test --no-env-file`. `--no-env-file` keeps real keys out of tests. Tests use synthetic fixtures (`src/fixture-smoke.json`) and fake `fetch` responses, never contact providers, and spend nothing. See [testing.md](./testing.md) for details.

| File | Covers |
|---|---|
| `src/schemas.test.ts` | Checked-in JSON Schemas match `z.toJSONSchema()`. Every saved run's `run.yaml`, `results.jsonl`, and `metrics.yaml` validate, and the `yaml-language-server` header is present. |
| `src/providers.test.ts` | Endpoints, auth headers, request and response shapes, prompt parity, score validation, timeouts, configuration failures, allowlist and key scoping, cost math |
| `src/runner.test.ts` | Fixture validation, split overlap rejection, seeded shuffle, one stripe per email, saved rows |
| `scripts/fixtures.test.ts` | MIME decoding, sanitization, digest failures, reproducible offline builds, synthetic separation |
| `src/report.test.ts` | Calibration, threshold rules, confusion counts, latency and cost, truncated or duplicate runs, subset runs, rejected Vertex baselines |
| `src/run-entry.test.ts` | Run specs point at real fixtures, argument parsing, dry-run without network or writes, skip-on-rerun, baseline combination |

Live runs are never part of the test suite. They go through `runs/<name>/run.ts` with real keys and a new output path.
