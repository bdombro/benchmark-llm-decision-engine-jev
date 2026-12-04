# Benchmark tests

## Purpose

The test suite validates the benchmark without reading `.env`, contacting providers, spending credits, or reproducing the live benchmark corpus. Tests use synthetic fixtures and fake `fetch` responses.

## Run tests

From `benchmark/`:

```sh
bun run --no-env-file typecheck
bun test --no-env-file
```

`--no-env-file` is intentional. Unit tests must remain deterministic and must never use a real API key.

## Test files

### `src/providers.test.ts`

Covers the native request and response contracts for:

- Gemini Flash-Lite structured generation
- Jev System One `noul`
- OpenAI Decisions `predicate`
- Gemini Decision `noul`

It also checks:

- exact model and endpoint selection
- authentication header form without exposing keys
- Composer prompt/schema parity for Flash-Lite
- native score validation
- timeout and explicit-failure behavior
- provider allowlisting and selected-key requirements
- public-rate cost estimation

Add provider contract tests here when changing an endpoint, prompt envelope, request shape, response parser, timeout, credential requirement, or cost calculation.

### `src/runner.test.ts`

Covers the fixture contract and striped execution:

- JSON fixture loading and validation
- duplicate IDs and family overlap rejection
- deterministic seeded shuffling
- one concurrent provider stripe per email
- saved rows for every provider/fixture pair

Add runner tests here for ordering, concurrency, output persistence, or fixture validation. Do not add live network calls.

### `scripts/fixtures.test.ts`

Covers acquisition and assembly behavior:

- mbox splitting and MIME decoding
- RFC 2047 subjects
- quoted-printable and base64 bodies
- multipart alternative selection
- HTML-to-text conversion
- address, tracker, and link sanitization
- source digest verification and offline behavior
- reproducible builds
- duplicate selection rejection
- source-labeled/provider-clearance metadata
- synthetic probe separation

Add tests here for source extraction, sanitization, rights metadata, selection, and reproducibility. Keep samples inert and synthetic.

### `src/report.test.ts`

Covers offline report math:

- Flash-Lite calibration at `>= 70`
- challenger threshold selection without exceeding baseline false positives
- unavailable thresholds when data is insufficient
- full-run confusion counts and holdout disagreements
- hard-negative false positives
- full-run latency and cost
- paired median latency
- unknown-cost handling
- duplicate/truncated run rejection
- Jev-only or other subset runs
- rejection of historical or unsupported baselines

Add report tests when changing a metric, denominator, threshold policy, uncertainty, or saved-run validation rule.

## What does not belong here

Do not put these in the unit suite:

- real provider calls
- `.env` values
- billable requests
- production or customer email
- non-deterministic network timing
- assertions that use a vendor's current live availability or account state

Live runs must have explicit user approval, one-shot behavior, a new output file, and a separate saved report. They belong under `runs/`.

## Focused test guidance

- Start with the smallest test file that covers the change.
- Use one fake response per behavior.
- Assert request shape and parsed result, not private implementation details.
- Keep labels and provenance out of provider-visible test requests.
- Test business metrics such as counts, denominators, thresholds, and failures.
- After focused tests pass, run the full offline suite and typecheck.

## Last offline verification

On December 3, 2026 (offline unit suite only; no live provider calls):

```text
bun run --no-env-file typecheck
tsc --noEmit
exit 0

bun test --no-env-file
42 pass, 0 fail
212 expect() calls
```
