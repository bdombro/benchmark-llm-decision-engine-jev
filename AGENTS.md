# AGENTS.md — benchmark

This directory is a Bun/TypeScript benchmark for comparing phishing classifiers. Keep
the runner deterministic, the saved evidence auditable, and all provider calls one-shot.

## Commands

Run commands from `benchmark/`:

- `bun run --no-env-file typecheck` — run `tsc --noEmit`
- `bun test --no-env-file` — run the offline test suite
- `bun run fixtures:prepare` — extract and sanitize fixture candidates
- `bun run fixtures:build` — build the reproducible fixture set
- `bun run fixtures:verify` — verify a built fixture set
- `bun run schemas:generate` — regenerate checked-in JSON Schemas
- `bun run runs:all -- --dry-run` — inspect run plans without provider calls or writes
- `bun run benchmark report --input <results.jsonl>` — report an existing run offline

Use the focused test file first, then the full offline suite and typecheck after behavior
changes. Skip test runs for documentation-only or comment-only edits. Never put real keys,
customer mail, or live provider access in unit tests.

## Layout

- `src/` — canonical runtime contracts, fixture loading, provider adapters, runner,
  report logic, and colocated `*.test.ts` / `fixture-smoke.json`
- `src/providers/` — one adapter per provider
- `scripts/` — fixture assembly, schema generation, the multi-run driver, and
  `fixtures.test.ts`
- `schemas/` — generated Draft 2020-12 JSON Schemas; do not hand-edit
- `docs/` — architecture and testing documentation (`architecture.md`, `testing.md`)
- `fixtures/`, `data/` — built fixtures and the pinned source/selection inputs
- `runs/` — immutable run metadata, JSONL attempts, metrics, and reports

## Contracts and data

1. Treat Zod definitions in `src/schemas.ts` as the source of truth for fixtures and saved
   artifacts. Infer TypeScript types from Zod where practical. Change the Zod schema first,
   regenerate `schemas/*.schema.json`, and verify the checked-in files in `schemas.test.ts`.
2. Use `safeParse` at input boundaries and report the first useful path and message. Do not
   weaken validation to make a saved run load.
3. Document TypeScript contracts with one-line JSDoc on named properties when meaning,
   units, null behavior, or side effects are not obvious. Put rationale on the branch or
   helper that owns it, not at every call site.
4. Keep fixture IDs unique and whole families in one calibration/holdout split. Fixture
   labels, provenance, review state, source IDs, and clearance metadata must never appear in
   provider-visible prompts or requests.
5. Preserve source attribution, sanitized-content hashes, review/clearance state, and
   provider-specific rights. A model does not establish ground truth. Unresolved or uncleared
   examples must remain outside headline metrics unless the reporting code explicitly models
   their status.
6. Fixture builds must be reproducible. Use pinned hashes, fixed seeds, local caches, and
   offline verification. Never follow content links, render active email content, or silently
   replace a changed source.

## Providers and runs

1. A provider adapter makes exactly one non-retried attempt with a pinned model, endpoint,
   timeout, native score scale, and request shape. Keep usage and public-rate cost metadata
   suitable for the saved run.
2. Preserve stripe execution: fixtures are shuffled once with the saved seed, then selected
   providers run concurrently for each email. Do not add retries or parallelism that changes
   this contract without updating tests and run artifacts.
3. Never overwrite `run.yaml`, `results.jsonl`, metrics, or reports from a saved run. Runners
   must skip existing outputs or refuse them. Use a new `--out-dir` or output path for a fresh
   run. Keep partial results if a fatal provider blocker stops a run.
4. Live runs are billable and require explicit user approval. Preview with `--dry-run`, check
   that only the selected providers' environment variables are required, and then run once.
   Do not invoke a live run merely to complete tests or fill a missing report.
5. Baselines are explicit. Do not relabel an unsupported historical run as
   `gemini-flash-lite`, and do not silently mix prompt variants. Baseline validation belongs
   in report/run loading, not in post-hoc edits to saved artifacts.
6. Reporting changes must preserve clear denominators, coverage, calibration/holdout
   boundaries, false-positive limits, unavailable-cost states, and validation of duplicate,
   truncated, or unsupported runs.

## Data File Formats

Pick the format from who reads it, how it is written, and what tools the consumer has—never by habit:

- **YAML**: Human/LLM-read whole documents (run metadata, computed metrics, config). Do not use YAML for append-only streaming.
- **JSON**: Machine-to-machine payloads or one-shot snapshots read/written by code.
- **JSONL**: Append-only streaming, crash-safe checkpoints, or grep-friendly record collections. Keep rows flat, omit repeated metadata (put it in a sibling YAML/JSON), and include a stable `key` on every line so one `rg` match returns the full record.
- **SQLite**: Multi-table relational state or 1,000+ rows needing ad-hoc filtering, joins, or sorting—only when the consumer has a SQL tool/driver. Never pick SQLite for an LLM that only has file-read/grep tools.
- **JSON Schema (`.schema.json`)**: Add only when external tools, editor validation (`# yaml-language-server: $schema=...`), or cross-language consumers need a formal contract. In npm/Bun apps, prefer Zod (`z.infer` + `safeParse` + `z.toJSONSchema()`) as the single source of truth so types, runtime validation, and JSON Schemas cannot drift.

## Ownership

Keep one clear owner per file and place shared behavior only where at least two concrete
consumers need it. Prefer relative imports for nearby code. Make the next likely edit and the
dependency direction obvious; for example, provider implementations depend on shared
contracts, while `scripts/` composes runtime code without becoming its authority.

Do not add compatibility shims, legacy aliases, or inferred privacy policy unless requested.
Ask before adding new storage, transmission, tracking, or provider capabilities. Do not
commit or push unless explicitly requested.
